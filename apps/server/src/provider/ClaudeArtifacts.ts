import type { Options as ClaudeQueryOptions, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  ClaudeSettings,
  ProviderListArtifactsResult,
  ProviderReadArtifactResult,
  ServerProvider,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { claudeArtifactOrigin } from "@t3tools/shared/providerArtifactDocument";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as RcRef from "effect/RcRef";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";

import { sendClaudeControlRequest } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import * as LaunchedChild from "../process/launchedChild.ts";
import {
  claudeArtifactDataUrl,
  type ClaudeArtifactFile,
  claudeArtifactPage,
  claudeSlidesDocument,
} from "./ClaudeArtifactPage.ts";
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
// `read_file` returns this many files whole in one call, and this many bytes in all. An artifact
// with more to load than these bytes opens on claude.ai, which also bounds what one page sends
// to a client.
const WHOLE_FILES_PER_CALL = 32;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 96;
// The one type drawn here: its slides are plain HTML and CSS. Every other type's page is its editor.
const SLIDES_TYPE = "3e9dc3d6-8a10-4143-ac0b-5af4f2b03a61";
const DECK_INDEX = "project/deck.json";
const DECK_CSS = "project/deck.css";
const DECK_SLIDE = /^project\/slides\/([A-Za-z0-9_-]{1,64})\.html$/;
// An uploaded file, or one a design system installed in the deck, as a slide or the index names it.
const DECK_ASSET = /(?<![\w.-])\/?(_blob\/[A-Za-z0-9_-]{1,128}|project\/ds\/[A-Za-z0-9._/-]+)/g;

const ListPayload = Schema.fromJsonString(
  Schema.Struct({
    artifacts: Schema.Array(
      Schema.Struct({
        slug: Schema.String,
        title: Schema.optional(Schema.String),
        url: Schema.String,
        rel: Schema.optional(Schema.String),
        updated_at: Schema.optional(Schema.String),
        type_slug: Schema.optional(Schema.String),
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
const ArtifactFile = Schema.Struct({
  path: Schema.String,
  size: Schema.optional(Schema.Number),
  /** The type's own file, as its editor's code is. */
  of_type: Schema.optional(Schema.Boolean),
  /** Served from another artifact: `read_file` does not read it. */
  ref: Schema.optional(Schema.String),
});
type ArtifactFile = typeof ArtifactFile.Type;
const FilesPayload = Schema.fromJsonString(Schema.Struct({ files: Schema.Array(ArtifactFile) }));
const WholeFilesSummary = Schema.fromJsonString(
  Schema.Struct({
    files: Schema.Array(
      Schema.Struct({
        uri: Schema.String,
        path: Schema.String,
        content_type: Schema.optional(Schema.String),
      }),
    ),
  }),
);
const AssetsPayload = Schema.fromJsonString(
  Schema.Struct({
    assets: Schema.Array(Schema.Struct({ opaque_id: Schema.String, size_bytes: Schema.Number })),
  }),
);
const AssetSummary = Schema.fromJsonString(
  Schema.Struct({ opaque_id: Schema.String, content_type: Schema.String }),
);
const DocumentSummary = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.optional(Schema.String),
    next_offset: Schema.optional(Schema.Number),
  }),
);
const decodeToolResult = Schema.decodeUnknownOption(
  Schema.Struct({
    isError: Schema.optional(Schema.Boolean),
    content: Schema.Array(
      Schema.Struct({
        text: Schema.optional(Schema.String),
        resource: Schema.optional(
          Schema.Struct({ uri: Schema.String, blob: Schema.optional(Schema.String) }),
        ),
      }),
    ),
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
      const mine = artifact.rel === undefined || artifact.rel === "mine";
      return [
        {
          id,
          title: artifact.title ?? "",
          url,
          // A deck's files are served to its owner alone.
          external:
            artifact.made_from_type === true && !(mine && artifact.type_slug === SLIDES_TYPE),
          ...(typeLabel ? { typeLabel } : {}),
          shared: !mine,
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

function claudeArtifactFiles(result: unknown): ReadonlyArray<ArtifactFile> | undefined {
  return decodeJsonBlock(FilesPayload, result)?.files;
}

export function claudeArtifactFileCount(result: unknown): number | undefined {
  return claudeArtifactFiles(result)?.length;
}

/** The files `read_file` returned whole for `paths`, by path. One it could not serve is absent. */
export function parseClaudeArtifactFileContents(
  result: unknown,
): ReadonlyMap<string, ClaudeArtifactFile> | undefined {
  const decoded = decodeToolResult(result);
  const summary = decodeJsonBlock(WholeFilesSummary, result);
  if (Option.isNone(decoded) || decoded.value.isError === true || summary === undefined) {
    return undefined;
  }
  const files = new Map<string, ClaudeArtifactFile>();
  for (const entry of summary.files) {
    const blob = decoded.value.content.find((block) => block.resource?.uri === entry.uri)?.resource
      ?.blob;
    if (blob === undefined) continue;
    files.set(entry.path, { type: entry.content_type ?? "", bytes: Buffer.from(blob, "base64") });
  }
  return files;
}

const DOCUMENT_BLOCK = /^<(untrusted-document-[0-9a-zA-Z]+)>([\s\S]*)<\/\1>\s*$/;

/** `read_asset` answers with the file, or with its text in a tag when it is text, as SVG is. */
export function parseClaudeArtifactAsset(result: unknown): ClaudeArtifactFile | undefined {
  const decoded = decodeToolResult(result);
  const type = decodeJsonBlock(AssetSummary, result)?.content_type;
  if (Option.isNone(decoded) || decoded.value.isError === true || type === undefined) {
    return undefined;
  }
  for (const block of decoded.value.content) {
    if (block.resource?.blob !== undefined) {
      return { type, bytes: Buffer.from(block.resource.blob, "base64") };
    }
    const text = block.text === undefined ? undefined : DOCUMENT_BLOCK.exec(block.text)?.[2];
    if (text !== undefined) return { type, bytes: new TextEncoder().encode(text) };
  }
  return undefined;
}

/**
 * One read of a page from `read_artifact`, which wraps it in a tag it names per call. A page too
 * long for one answer comes in parts of whole lines: `next` is where the following part starts.
 */
export function parseClaudeArtifactDocument(
  result: unknown,
): { readonly html: string; readonly version?: string; readonly next?: number } | undefined {
  const summary = decodeJsonBlock(DocumentSummary, result);
  for (const text of textBlocks(result) ?? []) {
    const html = DOCUMENT_BLOCK.exec(text)?.[2];
    if (html === undefined) continue;
    return {
      html,
      ...(summary?.version === undefined ? {} : { version: summary.version }),
      ...(summary?.next_offset === undefined ? {} : { next: summary.next_offset }),
    };
  }
  return undefined;
}

/** `read_file` takes so many paths a call. */
function wholeFileCalls(paths: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> {
  const calls: Array<ReadonlyArray<string>> = [];
  for (let start = 0; start < paths.length; start += WHOLE_FILES_PER_CALL) {
    calls.push(paths.slice(start, start + WHOLE_FILES_PER_CALL));
  }
  return calls;
}

const byteLength = (files: Iterable<{ readonly bytes: Uint8Array }>) => {
  let total = 0;
  for (const file of files) total += file.bytes.length;
  return total;
};
const utf8 = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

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

  const wholeFiles = Effect.fn("ClaudeArtifacts.wholeFiles")(function* (
    artifactId: string,
    paths: ReadonlyArray<string>,
  ) {
    const files = new Map<string, ClaudeArtifactFile>();
    const answers = yield* Effect.forEach(
      wholeFileCalls(paths),
      (some) => call("read_file", { slug: artifactId, paths: some }),
      { concurrency: "unbounded" },
    );
    for (const answer of answers) {
      const read = parseClaudeArtifactFileContents(answer);
      if (read === undefined) return yield* unreadable;
      for (const [path, file] of read) files.set(path, file);
    }
    return files;
  });

  /** A page `read_file` will not hand over whole, as one that other people have written in. */
  const pageInParts = Effect.fn("ClaudeArtifacts.pageInParts")(function* (artifactId: string) {
    let html = "";
    let version: string | undefined;
    let offset: number | undefined;
    do {
      const part = parseClaudeArtifactDocument(
        yield* call("read_artifact", {
          slug: artifactId,
          ...(offset === undefined ? {} : { offset }),
        }),
      );
      // A part of another version, or one that does not move on, cannot be joined to the rest.
      if (
        part === undefined ||
        (version !== undefined && part.version !== version) ||
        (part.next !== undefined && part.next <= (offset ?? 0))
      ) {
        return yield* unreadable;
      }
      html += part.html;
      version = part.version;
      offset = part.next;
    } while (offset !== undefined && html.length <= MAX_BYTES);
    return html.length > MAX_BYTES ? undefined : html;
  });

  const tooLarge = (files: ReadonlyArray<ArtifactFile>) =>
    files.length > MAX_FILES ||
    files.reduce((total, file) => total + (file.size ?? 0), 0) > MAX_BYTES;

  const deck = Effect.fn("ClaudeArtifacts.deck")(function* (
    artifactId: string,
    own: ReadonlyArray<ArtifactFile>,
  ): Effect.fn.Return<ProviderReadArtifactResult, ClaudeArtifactsError> {
    const paths = new Set(own.map((file) => file.path));
    if (!paths.has(DECK_INDEX)) return { kind: "external", reason: "editor" };
    const parts = own.filter(
      (file) => file.path === DECK_INDEX || file.path === DECK_CSS || DECK_SLIDE.test(file.path),
    );
    if (tooLarge(parts)) return { kind: "external", reason: "size" };
    const files = yield* wholeFiles(
      artifactId,
      parts.map((file) => file.path),
    );
    const index = files.get(DECK_INDEX);
    if (index === undefined) return yield* unreadable;

    // Pictures and fonts come while they fit: one left out shows as an empty box.
    let room = MAX_BYTES - byteLength(files.values());
    const named = new Set(
      [...files.values()].flatMap((file) =>
        [...utf8(file.bytes).matchAll(DECK_ASSET)].flatMap((match) => match[1] ?? []),
      ),
    );
    const fits = (size: number | undefined) => {
      if (size === undefined || size > room) return false;
      room -= size;
      return true;
    };
    const installed = own.filter((file) => named.has(file.path) && fits(file.size));
    const uploads = [...named].filter((name) => name.startsWith("_blob/")).slice(0, MAX_FILES);
    const sizes =
      uploads.length === 0
        ? undefined
        : decodeJsonBlock(
            AssetsPayload,
            yield* call("list_assets", { slug: artifactId, limit: 1000 }),
          );
    const uploaded = uploads.filter((name) =>
      fits(sizes?.assets.find((asset) => `_blob/${asset.opaque_id}` === name)?.size_bytes),
    );
    const assets = new Map<string, string>();
    const [installedFiles, uploadedFiles] = yield* Effect.all(
      [
        wholeFiles(
          artifactId,
          installed.map((file) => file.path),
        ),
        Effect.forEach(
          uploaded,
          (name) =>
            call("read_asset", {
              slug: artifactId,
              id: name.slice("_blob/".length),
              max_bytes: MAX_BYTES,
            }).pipe(
              Effect.map(parseClaudeArtifactAsset),
              // One picture that cannot be read leaves its box empty; the deck still shows.
              Effect.orElseSucceed(() => undefined),
              Effect.map((file) => [name, file] as const),
            ),
          { concurrency: 4 },
        ),
      ],
      { concurrency: "unbounded" },
    );
    for (const [path, file] of installedFiles) assets.set(path, claudeArtifactDataUrl(file));
    for (const [name, file] of uploadedFiles) {
      if (file !== undefined) assets.set(name, claudeArtifactDataUrl(file));
    }

    const html = claudeSlidesDocument({
      index: utf8(index.bytes),
      css: utf8(files.get(DECK_CSS)?.bytes ?? new Uint8Array()),
      slides: new Map(
        [...files].flatMap(([path, file]) => {
          const id = DECK_SLIDE.exec(path)?.[1];
          return id === undefined ? [] : [[id, utf8(file.bytes)] as const];
        }),
      ),
      assets,
    });
    return html === undefined
      ? { kind: "external", reason: "editor" }
      : { kind: "document", html, inert: true };
  });

  const read = Effect.fn("ClaudeArtifacts.read")(function* (
    artifactId: string,
  ): Effect.fn.Return<ProviderReadArtifactResult, ClaudeArtifactsError> {
    const [declaration, listing] = yield* Effect.all(
      [call("read_declaration", { slug: artifactId }), call("list_files", { slug: artifactId })],
      { concurrency: "unbounded" },
    );
    const listed = claudeArtifactFiles(listing);
    if (listed === undefined) return { kind: "external", reason: "files" };
    if (listed.some((file) => file.of_type === true)) {
      return yield* deck(
        artifactId,
        listed.filter((file) => file.of_type !== true),
      );
    }
    // T3 has no runtime for connectors or saved data, so such pages stay on claude.ai.
    if (claudeArtifactDeclaresCapabilities(declaration) !== false) {
      return { kind: "external", reason: "capabilities" };
    }
    if (
      !listed.some((file) => file.path === "index.html") ||
      listed.some((file) => file.ref !== undefined)
    ) {
      return { kind: "external", reason: "files" };
    }
    if (tooLarge(listed)) return { kind: "external", reason: "size" };

    if (listed.length === 1) {
      const page = yield* wholeFiles(artifactId, ["index.html"]).pipe(
        Effect.map((files) => files.get("index.html")),
        Effect.orElseSucceed(() => undefined),
      );
      const html =
        page === undefined
          ? yield* pageInParts(artifactId)
          : page.bytes.length > MAX_BYTES
            ? undefined
            : utf8(page.bytes);
      return html === undefined ? { kind: "external", reason: "size" } : { kind: "document", html };
    }

    // A page's files resolve against its own address, which only a well-formed id gives.
    const origin = claudeArtifactOrigin(artifactId);
    if (origin === undefined) return { kind: "external", reason: "files" };
    const files = yield* wholeFiles(
      artifactId,
      listed.map((file) => file.path),
    );
    if (listed.some((file) => !files.has(file.path))) return yield* unreadable;
    if (byteLength(files.values()) > MAX_BYTES) return { kind: "external", reason: "size" };
    return claudeArtifactPage({ origin, files });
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
