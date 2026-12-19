import {
  type ArtifactContextRecord,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadProjection,
  type ProviderInteractionMode,
  ProviderInstanceId,
  type RuntimeMode,
} from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";

import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import type { Caller } from "../../threadAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { CLAUDE_ARTIFACT_EDIT_MAX_CHARS, ClaudeArtifactToolkit } from "./tools.ts";

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

const PASTED_LINK = /^https:\/\/claude\.ai\/artifacts?\/[A-Za-z0-9_-]+$/;
const NOT_ATTACHED =
  "Only an artifact the user attached to this thread can be reached. Ask them to add it from the Claude Artifacts panel with Add to chat.";

type ThreadCaller = Caller & { readonly caller: NonNullable<Caller["caller"]> };

/**
 * What the user put in this thread themselves: artifacts they attached, and the text they typed.
 * A message an agent, a schedule, a guest or a linked environment sent names nothing here, or
 * injected text could point an agent at any of the account's private pages.
 */
export function attachedByUser(messages: OrchestrationV2ThreadProjection["messages"]) {
  const written = messages.filter(
    (message) =>
      message.role === "user" &&
      message.createdBy === "user" &&
      message.context?.guest === undefined &&
      message.scheduledTaskId === undefined &&
      message.linkedSender === undefined &&
      message.notification === undefined &&
      message.delegatedCompletion === undefined,
  );
  const records = written.flatMap((message) => {
    const referenced = new Set(
      collectComposerContextReferences(message.text).map((reference) => reference.contextId),
    );
    return (message.context?.records ?? []).filter(
      (record): record is ArtifactContextRecord =>
        record.kind === "artifact" && !("payload" in record) && referenced.has(record.contextId),
    );
  });
  return { records, text: written.map((message) => message.text).join("\n") };
}

/**
 * What an edit needs before it is sent. It publishes at once and nothing here takes it back, so
 * only Full access sends it unasked.
 */
export function editConsent(input: {
  readonly interactionMode: ProviderInteractionMode;
  readonly runtimeMode: RuntimeMode;
  readonly ceiling: RuntimeMode | undefined;
}) {
  if (input.interactionMode === "plan") return "refused" as const;
  return input.runtimeMode === "full-access" &&
    (input.ceiling === undefined || input.ceiling === "full-access")
    ? ("none" as const)
    : ("approval" as const);
}

const userAttached = (caller: ThreadCaller) =>
  caller.threads.getThreadRecords(caller.caller.id, ["messages"], { messageRoles: ["user"] }).pipe(
    Effect.mapError(unavailable),
    Effect.map(({ messages }) => attachedByUser(messages)),
  );

/** Artifacts belong to a provider login, whatever provider the calling agent runs on. */
const artifactsOf = Effect.fn("ClaudeArtifactTools.artifactsOf")(function* (
  caller: ThreadCaller,
  asked: string | undefined,
) {
  const browsing = (yield* (yield* ProviderRegistry.ProviderRegistry).getProviders)
    .filter((provider) => provider.enabled && provider.browsesArtifacts === true)
    .map((provider) => provider.instanceId);
  if (browsing.includes(caller.scope.thread?.providerInstanceId ?? ProviderInstanceId.make("-"))) {
    return yield* refused("This thread's provider has Claude's own artifact tools. Use those.");
  }
  const instanceId = asked ?? (browsing.length === 1 ? browsing[0] : undefined);
  if (instanceId === undefined || !browsing.some((candidate) => candidate === instanceId)) {
    return yield* refused(
      browsing.length === 0
        ? "No signed-in provider here has artifacts. The user signs in to Claude with a Claude subscription in T3 Code's settings."
        : `Pass \`instanceId\`, one of: ${browsing.join(", ")}.`,
    );
  }
  const instance = yield* (yield* ProviderInstanceRegistry.ProviderInstanceRegistry).getInstance(
    ProviderInstanceId.make(instanceId),
  );
  if (instance?.artifacts === undefined) return yield* unavailable();
  return instance.artifacts;
});

const spoken = <E extends { readonly detail: string }>(
  effect: Effect.Effect<{ readonly refused: boolean; readonly text: string }, E>,
) =>
  effect.pipe(
    Effect.mapError((error) => refused(error.detail)),
    Effect.flatMap(({ refused: failed, text }) =>
      failed ? Effect.fail(refused(text)) : Effect.succeed({ text }),
    ),
  );

const handlers = {
  t3_claude_artifact_read: McpToolAccess.actsAsLocalThread(
    "read the user's Claude Artifacts",
    Effect.fnUntraced(function* (
      input: {
        readonly artifact: string;
        readonly instanceId?: string;
        readonly offset?: number;
        readonly limit?: number;
      },
      caller,
    ) {
      const attached = yield* userAttached(caller);
      const record = attached.records.find(
        (candidate) => candidate.artifactId === input.artifact || candidate.url === input.artifact,
      );
      const pasted = PASTED_LINK.test(input.artifact) && attached.text.includes(input.artifact);
      if (record === undefined && !pasted) return yield* refused(NOT_ATTACHED);
      const artifacts = yield* artifactsOf(caller, record?.instanceId ?? input.instanceId);
      return yield* spoken(
        artifacts.source({
          artifact: record?.artifactId ?? input.artifact,
          offset: input.offset,
          limit: input.limit,
        }),
      );
    }),
  ),
  t3_claude_artifact_edit: McpToolAccess.actsAsLocalThread(
    "change the user's Claude Artifacts",
    Effect.fnUntraced(function* (
      input: {
        readonly artifactId: string;
        readonly baseVersion: string;
        readonly edits: ReadonlyArray<{ readonly oldText: string; readonly newText: string }>;
      },
      caller,
      check,
    ) {
      const record = (yield* userAttached(caller)).records.find(
        (candidate) => candidate.artifactId === input.artifactId,
      );
      if (record === undefined) return yield* refused(NOT_ATTACHED);
      const size = input.edits.reduce(
        (total, edit) => total + edit.oldText.length + edit.newText.length,
        0,
      );
      if (size > CLAUDE_ARTIFACT_EDIT_MAX_CHARS) {
        return yield* refused(
          `Not edited: the edits come to ${size} characters, over the ${CLAUDE_ARTIFACT_EDIT_MAX_CHARS} one call may carry.`,
        );
      }
      const consent = editConsent({
        interactionMode: caller.limits.interactionMode,
        runtimeMode: caller.limits.runtimeMode,
        ceiling: caller.scope.runtimeModeCeiling,
      });
      if (consent === "refused") {
        return yield* refused("Not edited: this thread is in plan mode, which changes nothing.");
      }
      const artifacts = yield* artifactsOf(caller, record.instanceId);
      if (consent === "approval") {
        if (!(yield* McpClientInput.approvalsShown)) {
          return yield* refused(
            "Not edited: this thread is not in Full access, and its provider cannot ask the user to approve an edit. The user can switch the thread to Full access.",
          );
        }
        const message = editQuestion(record, input.edits);
        if (message === undefined) {
          return yield* refused(
            `Not edited: these edits are too long to show the user for approval, which takes ${CLAUDE_ARTIFACT_APPROVAL_MAX_CHARS} characters. Send smaller edits, or the user can switch the thread to Full access.`,
          );
        }
        const state = editState(record, input);
        const key = "claude-artifact-edit";
        const reply = yield* McpClientInput.answered(key);
        const answer =
          reply === undefined
            ? yield* McpClientInput.askApproval({ key, state, message })
            : reply.state === state
              ? reply.answer
              : "unconfirmed";
        if (answer !== "accepted") {
          return yield* refused(
            answer === "asked"
              ? "Waiting for the user to approve this edit."
              : "Not edited: the user did not approve this edit.",
          );
        }
        // Approval can take minutes: the thread may have ended or gone to plan mode meanwhile.
        const now = yield* check;
        if (now.limits.interactionMode === "plan") {
          return yield* refused("Not edited: this thread is in plan mode, which changes nothing.");
        }
      }
      return yield* spoken(
        artifacts.edit({
          artifactId: input.artifactId,
          baseVersion: input.baseVersion,
          edits: input.edits,
        }),
      );
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ClaudeArtifactToolkit.tools>;

/** Names exactly what was approved: an answer to one set of edits never approves another. */
const editState = (
  record: ArtifactContextRecord,
  input: {
    readonly artifactId: string;
    readonly baseVersion: string;
    readonly edits: ReadonlyArray<{ readonly oldText: string; readonly newText: string }>;
  },
) => JSON.stringify([record.instanceId, input.artifactId, input.baseVersion, input.edits]);

export const CLAUDE_ARTIFACT_APPROVAL_MAX_CHARS = 4_000;

/**
 * What the person approves: every replacement, whole. Each text is quoted on one line, so none
 * can read as part of the question. Undefined when that is more than a person can be shown.
 */
export function editQuestion(
  record: Pick<ArtifactContextRecord, "title" | "url">,
  edits: ReadonlyArray<{ readonly oldText: string; readonly newText: string }>,
) {
  const question = [
    `Edit the Claude Artifact ${JSON.stringify(record.title)} (${record.url})? The change goes live at once.`,
    ...edits.map(
      (edit, index) =>
        `${index + 1}. Replace: ${JSON.stringify(edit.oldText)}\n   With: ${JSON.stringify(edit.newText)}`,
    ),
  ].join("\n");
  return question.length > CLAUDE_ARTIFACT_APPROVAL_MAX_CHARS ? undefined : question;
}

export const layer = McpToolAccess.toLayer(ClaudeArtifactToolkit, handlers);
