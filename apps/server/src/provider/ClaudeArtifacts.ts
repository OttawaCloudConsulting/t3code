import type { Options as ClaudeQueryOptions, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  ClaudeSettings,
  ProviderListArtifactsResult,
  ProviderReadArtifactResult,
  ServerProvider,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as RcRef from "effect/RcRef";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";

import { sendClaudeControlRequest } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import * as LaunchedChild from "../process/launchedChild.ts";
import { spawnClaudeProbeOffThread, spawnClaudeProbeThroughLauncher } from "./ClaudeProvider.ts";
import { resolveClaudeSdkExecutablePath } from "./Drivers/ClaudeExecutable.ts";
import { makeClaudeEnvironment } from "./Drivers/ClaudeHome.ts";

export class ClaudeArtifactsError extends Schema.TaggedError<ClaudeArtifactsError>()(
  "ClaudeArtifactsError",
  {
    reason: Schema.Literals(["unavailable", "start", "call", "response"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "Claude Artifacts is not available for this sign-in. Sign in to Claude Code with a Claude subscription, then try again.";
      case "start":
        return "Claude Code could not start to read your artifacts.";
      case "call":
        return "Claude could not read your artifacts.";
      case "response":
        return "Claude returned artifacts in a form this version of T3 Code cannot read.";
    }
  }
}

/**
 * Claude Code serves artifacts to a claude.ai login only: not to an API key, a cloud provider or a
 * custom endpoint. This reads the last status check; opening the surface is the real test.
 */
export function claudeLoginBrowsesArtifacts(auth: ServerProvider["auth"]): boolean {
  // Every other type the status check reports is a subscription's name.
  return (
    auth.status === "authenticated" &&
    auth.type !== undefined &&
    !["apiKey", "bedrock", "customEndpoint"].includes(auth.type)
  );
}

const ARTIFACTS_SERVER = "claude-artifacts";
// Claude Code names a missing server this way, which is how it reports a login without artifacts.
const ARTIFACTS_SERVER_MISSING = `MCP server not connected: ${ARTIFACTS_SERVER}`;
// The tool's own ceiling for one unpaged list.
const LIST_LIMIT = 500;
const START_TIMEOUT = "25 seconds";
const CALL_TIMEOUT = "30 seconds";
// Listing and opening come in bursts; one process serves a burst and then exits.
const IDLE_TIME_TO_LIVE = "2 minutes";

const ListPayload = Schema.fromJsonString(
  Schema.Struct({
    artifacts: Schema.Array(
      Schema.Struct({
        slug: Schema.String,
        title: Schema.optional(Schema.String),
        url: Schema.String,
        rel: Schema.optional(Schema.String),
        updated_at: Schema.optional(Schema.String),
        type_title: Schema.optional(Schema.String),
        made_from_type: Schema.optional(Schema.Boolean),
        soft_deleted: Schema.optional(Schema.Boolean),
      }),
    ),
  }),
);
const DeclarationPayload = Schema.fromJsonString(
  Schema.Struct({ capabilities: Schema.Record(Schema.String, Schema.Unknown) }),
);
const FilesPayload = Schema.fromJsonString(
  Schema.Struct({ files: Schema.Array(Schema.Struct({ path: Schema.String })) }),
);
const DocumentSummary = Schema.fromJsonString(
  Schema.Struct({ next_offset: Schema.optional(Schema.Unknown) }),
);
const decodeToolResult = Schema.decodeUnknownOption(
  Schema.Struct({
    isError: Schema.optional(Schema.Boolean),
    content: Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) })),
  }),
);

function textBlocks(result: unknown): ReadonlyArray<string> | undefined {
  const decoded = decodeToolResult(result);
  if (Option.isNone(decoded) || decoded.value.isError === true) return undefined;
  return decoded.value.content.flatMap((block) => (block.text === undefined ? [] : [block.text]));
}

/** A notice can precede the JSON, in the same block or its own, when others wrote in the result. */
function decodeJsonBlock<A>(schema: Schema.Codec<A, string>, result: unknown): A | undefined {
  const decode = Schema.decodeUnknownOption(schema);
  for (const text of textBlocks(result) ?? []) {
    const start = text.indexOf("{");
    if (start === -1) continue;
    const decoded = decode(text.slice(start));
    if (Option.isSome(decoded)) return decoded.value;
  }
  return undefined;
}

const isIsoDateTime = (value: string) => !Number.isNaN(Date.parse(value));

export function parseClaudeArtifactList(result: unknown): ProviderListArtifactsResult | undefined {
  const payload = decodeJsonBlock(ListPayload, result);
  if (payload === undefined) return undefined;
  return {
    truncated: payload.artifacts.length >= LIST_LIMIT,
    artifacts: payload.artifacts.flatMap((artifact) => {
      const id = artifact.slug.trim();
      const url = artifact.url.trim();
      // Only claude.ai links are opened, so a tampered entry cannot send the user elsewhere.
      if (id.length === 0 || artifact.soft_deleted === true || !isClaudeArtifactUrl(url)) return [];
      const typeLabel = artifact.type_title?.trim();
      return [
        {
          id,
          title: artifact.title ?? "",
          url,
          external: artifact.made_from_type === true,
          ...(typeLabel ? { typeLabel } : {}),
          shared: artifact.rel !== undefined && artifact.rel !== "mine",
          ...(artifact.updated_at !== undefined && isIsoDateTime(artifact.updated_at)
            ? { updatedAt: artifact.updated_at }
            : {}),
        },
      ];
    }),
  };
}

function isClaudeArtifactUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && url.hostname === "claude.ai";
}

/** Undefined when the answer is unreadable, which callers treat as needing claude.ai. */
export function claudeArtifactDeclaresCapabilities(result: unknown): boolean | undefined {
  const payload = decodeJsonBlock(DeclarationPayload, result);
  return payload === undefined ? undefined : Object.keys(payload.capabilities).length > 0;
}

export function claudeArtifactFileCount(result: unknown): number | undefined {
  return decodeJsonBlock(FilesPayload, result)?.files.length;
}

// A one-file page that loads a path of its own address needs claude.ai to serve it, as it serves
// the libraries under `/_runtime/`: named by a tag, or by a script that imports or fetches one.
const OWN_FILE =
  /<(?:script|link|img|iframe|source|audio|video)\b[^>]*?\s(?:src|href)\s*=\s*["']?(?![a-z][a-z0-9+.-]*:|\/\/|#)[^"'\s>]|["'`]\/_runtime\//i;
const DOCUMENT_BLOCK = /^<(untrusted-document-[0-9a-zA-Z]+)>([\s\S]*)<\/\1>\s*$/;

/** The tool wraps the page in a tag it names per call and reports a cut page with `next_offset`. */
export function parseClaudeArtifactDocument(
  result: unknown,
): ProviderReadArtifactResult | undefined {
  const blocks = textBlocks(result);
  if (blocks === undefined) return undefined;
  const summary = decodeJsonBlock(DocumentSummary, result);
  if (summary?.next_offset !== undefined) return { kind: "external", reason: "size" };
  for (const text of blocks) {
    const html = DOCUMENT_BLOCK.exec(text)?.[2];
    if (html === undefined) continue;
    return OWN_FILE.test(html) ? { kind: "external", reason: "files" } : { kind: "document", html };
  }
  return undefined;
}

const ReadSummary = Schema.fromJsonString(
  Schema.Struct({
    slug: Schema.String,
    version: Schema.String,
    read: Schema.optional(Schema.String),
    owned_by_user: Schema.optional(Schema.Boolean),
  }),
);
const decodeReadSummary = Schema.decodeUnknownOption(ReadSummary);

/**
 * What `read_artifact` says about the page, for a decision that must not trust the page. Only the
 * first block counts, and only when all of it is the summary and the page follows in its own
 * block: text a page's author wrote can then never stand in for it.
 */
function parseClaudeArtifactSummary(result: unknown) {
  const blocks = textBlocks(result);
  if (blocks === undefined || !blocks.slice(1).some((block) => DOCUMENT_BLOCK.test(block))) {
    return undefined;
  }
  return Option.getOrUndefined(decodeReadSummary(blocks[0]));
}

const liveVersion = (version: string) => version.replace(/#part$/, "");

/**
 * Why T3 Code will not change an artifact, or undefined when it may. An edit publishes at once,
 * outside any checkpoint, so the page must be the user's alone, plain, and at the version the
 * agent read.
 */
export function claudeArtifactEditRefusal(input: {
  readonly page: unknown;
  readonly declaration: unknown;
  readonly files: unknown;
  readonly baseVersion: string;
}) {
  const summary = parseClaudeArtifactSummary(input.page);
  if (summary === undefined) {
    return "This artifact cannot be edited here: it is not a plain page T3 Code can read.";
  }
  if (summary.owned_by_user !== true || summary.read !== "owner") {
    return "Not edited: only a private artifact the user owns can be changed from T3 Code. This one is shared or belongs to someone else.";
  }
  if (liveVersion(summary.version) !== liveVersion(input.baseVersion)) {
    return `Not edited: the artifact is now at version ${liveVersion(summary.version)}. Read it again and edit from that version.`;
  }
  if (
    claudeArtifactFileCount(input.files) !== 1 ||
    claudeArtifactDeclaresCapabilities(input.declaration) !== false
  ) {
    return "Not edited: only a plain one-file page can be changed from T3 Code. This one has more files, or uses connectors or saved data.";
  }
  return undefined;
}

/**
 * Reads the signed-in account's artifacts through Claude Code's own artifacts server, without a
 * model turn. Claude Code serves it only to a recognised entrypoint with its built-in tools on and
 * without strict MCP config, so this session keeps those and drops everything else it can.
 */
export const makeClaudeArtifacts = Effect.fn("makeClaudeArtifacts")(function* (input: {
  readonly settings: ClaudeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;

  const open = Effect.gen(function* () {
    const environment = yield* makeClaudeEnvironment(input.settings, input.environment);
    const executablePath = yield* resolveClaudeSdkExecutablePath(
      input.settings.binaryPath,
      environment,
    );
    const { query } = yield* Effect.tryPromise({
      try: () => import("@anthropic-ai/claude-agent-sdk"),
      catch: (cause) => new ClaudeArtifactsError({ reason: "start", cause }),
    });
    const options: ClaudeQueryOptions = {
      ...(platform === "win32"
        ? { spawnClaudeCodeProcess: spawnClaudeProbeOffThread }
        : platform === "linux"
          ? {
              spawnClaudeCodeProcess: spawnClaudeProbeThroughLauncher(
                LaunchedChild.makeLaunch(spawner),
              ),
            }
          : {}),
      persistSession: false,
      pathToClaudeCodeExecutable: executablePath,
      // No user or project settings: their hooks, plugins and MCP servers have no part in this.
      settingSources: [],
      settings: { disableAllHooks: true },
      allowedTools: [],
      mcpServers: {},
      env: {
        ...environment,
        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
        CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
        CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
      },
      cwd: input.cwd,
      stderr: () => {},
    };
    const live = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          let endPrompt = () => {};
          const promptEnded = new Promise<void>((resolve) => {
            endPrompt = resolve;
          });
          const session = query({
            // oxlint-disable-next-line require-yield -- never yields, so no prompt reaches the API
            prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
              await promptEnded;
            })(),
            options,
          });
          return { session, endPrompt };
        },
        catch: (cause) => new ClaudeArtifactsError({ reason: "start", cause }),
      }),
      ({ session, endPrompt }) =>
        Effect.sync(() => {
          endPrompt();
          session.close();
        }),
    );
    yield* Effect.tryPromise({
      try: () => live.session.initializationResult(),
      catch: (cause) => new ClaudeArtifactsError({ reason: "start", cause }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: START_TIMEOUT,
        orElse: () => Effect.fail(new ClaudeArtifactsError({ reason: "start" })),
      }),
    );
    return live.session;
  });

  const session = yield* RcRef.make({ acquire: open, idleTimeToLive: IDLE_TIME_TO_LIVE });

  const call = Effect.fn("ClaudeArtifacts.call")(
    function* (tool: string, args: Record<string, unknown>) {
      yield* Effect.annotateCurrentSpan({ tool });
      const query = yield* RcRef.get(session);
      return yield* Effect.tryPromise({
        try: () =>
          sendClaudeControlRequest(query, {
            subtype: "mcp_call",
            tool: `mcp__${ARTIFACTS_SERVER}__${tool}`,
            arguments: args,
            result_not_for_model: true,
          }),
        catch: (cause) =>
          new ClaudeArtifactsError({
            reason:
              cause instanceof Error && cause.message.includes(ARTIFACTS_SERVER_MISSING)
                ? "unavailable"
                : "call",
            cause,
          }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: CALL_TIMEOUT,
          orElse: () => Effect.fail(new ClaudeArtifactsError({ reason: "call" })),
        }),
      );
    },
    // A failed call may mean the process died; the next one starts a fresh session.
    Effect.tapError(() => RcRef.invalidate(session)),
    Effect.scoped,
  );

  const unreadable = Effect.fail(new ClaudeArtifactsError({ reason: "response" }));

  const list = call("list_artifacts", { limit: LIST_LIMIT }).pipe(
    Effect.flatMap((result) => {
      const parsed = parseClaudeArtifactList(result);
      return parsed === undefined ? unreadable : Effect.succeed(parsed);
    }),
  );

  const read = Effect.fn("ClaudeArtifacts.read")(function* (
    artifactId: string,
  ): Effect.fn.Return<ProviderReadArtifactResult, ClaudeArtifactsError> {
    // T3 has no runtime for connectors, saved data or sibling files, so such pages stay on claude.ai.
    const [declaration, files] = yield* Effect.all(
      [call("read_declaration", { slug: artifactId }), call("list_files", { slug: artifactId })],
      { concurrency: "unbounded" },
    );
    if (claudeArtifactDeclaresCapabilities(declaration) !== false) {
      return { kind: "external", reason: "capabilities" };
    }
    if (claudeArtifactFileCount(files) !== 1) return { kind: "external", reason: "files" };
    const document = parseClaudeArtifactDocument(
      yield* call("read_artifact", { slug: artifactId }),
    );
    return document === undefined ? yield* unreadable : document;
  });

  /** A tool's own words for an agent, refusals included: they name the fix, as a stale version does. */
  const transcript = (result: unknown) => {
    const decoded = decodeToolResult(result);
    if (Option.isNone(decoded)) return unreadable;
    return Effect.succeed({
      refused: decoded.value.isError === true,
      text: decoded.value.content.flatMap((block) => block.text ?? []).join("\n"),
    });
  };

  const source = (input: {
    readonly artifact: string;
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
  }) =>
    call("read_artifact", {
      slug: input.artifact,
      ...(input.offset === undefined ? {} : { offset: input.offset }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
    }).pipe(Effect.flatMap(transcript));

  /**
   * `shared_live` is never sent: Anthropic's server then refuses a page other people can see,
   * should the checks here ever miss one.
   */
  const edit = Effect.fn("ClaudeArtifacts.edit")(function* (input: {
    readonly artifactId: string;
    readonly baseVersion: string;
    readonly edits: ReadonlyArray<{ readonly oldText: string; readonly newText: string }>;
  }) {
    const slug = { slug: input.artifactId };
    const [page, declaration, files] = yield* Effect.all(
      [
        call("read_artifact", { ...slug, limit: 1 }),
        call("read_declaration", slug),
        call("list_files", slug),
      ],
      { concurrency: "unbounded" },
    );
    const refusal = claudeArtifactEditRefusal({
      page,
      declaration,
      files,
      baseVersion: input.baseVersion,
    });
    if (refusal !== undefined) return { refused: true, text: refusal };
    return yield* call("edit_version", {
      ...slug,
      base_version: input.baseVersion,
      edits: input.edits.map(({ oldText, newText }) => ({ old_text: oldText, new_text: newText })),
    }).pipe(Effect.flatMap(transcript));
  });

  return { list, read, source, edit };
});
