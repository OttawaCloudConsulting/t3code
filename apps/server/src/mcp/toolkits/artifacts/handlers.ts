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
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { ClaudeArtifactToolkit } from "./tools.ts";

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

const LABS_OFF =
  "Claude Artifacts is off on this machine. The user can turn it on in its Settings → Labs.";
const PASTED_LINK = /^https:\/\/claude\.ai\/artifacts?\/[A-Za-z0-9_-]+$/;
const NOT_ATTACHED =
  "Only an artifact the user attached to this thread can be reached. Ask them to add it from the Claude Artifacts panel with Add to chat.";
const EDIT_MAX_CHARS = 128_000;
const APPROVAL_MAX_CHARS = 4_000;

// Only user-typed messages authorize access; otherwise injected text could reach private artifacts.
export function attachedByUser(messages: OrchestrationV2ThreadProjection["messages"]) {
  const written = messages.filter(
    (m) =>
      m.role === "user" &&
      m.createdBy === "user" &&
      m.context?.guest === undefined &&
      m.scheduledTaskId === undefined &&
      m.linkedSender === undefined &&
      m.notification === undefined &&
      m.delegatedCompletion === undefined,
  );
  const records = written.flatMap((m) => {
    const referenced = new Set(collectComposerContextReferences(m.text).map((r) => r.contextId));
    return (m.context?.records ?? []).filter(
      (r): r is ArtifactContextRecord =>
        r.kind === "artifact" && !("payload" in r) && referenced.has(r.contextId),
    );
  });
  return { records, text: written.map((m) => m.text).join("\n") };
}

// Edits publish live outside any checkpoint, so only Full access sends them without asking.
export function editConsent(input: {
  readonly interactionMode: ProviderInteractionMode;
  readonly runtimeMode: RuntimeMode;
  readonly ceiling: RuntimeMode | undefined;
}) {
  if (input.interactionMode === "plan") return "refused" as const;
  return input.runtimeMode === "full-access" && (input.ceiling ?? "full-access") === "full-access"
    ? ("none" as const)
    : ("approval" as const);
}

// JSON-quote each replacement on one line so untrusted text cannot spoof the approval prompt.
export function editQuestion(
  record: Pick<ArtifactContextRecord, "title" | "url">,
  edits: ReadonlyArray<{ readonly oldText: string; readonly newText: string }>,
) {
  const question = [
    `Edit the Claude Artifact ${JSON.stringify(record.title)} (${record.url})? The change goes live at once.`,
    ...edits.map(
      (e, i) =>
        `${i + 1}. Replace: ${JSON.stringify(e.oldText)}\n   With: ${JSON.stringify(e.newText)}`,
    ),
  ].join("\n");
  return question.length > APPROVAL_MAX_CHARS ? undefined : question;
}

// Binds approval to this exact account, artifact, version, and edit list so consent cannot be replayed.
const editState = (...parts: ReadonlyArray<unknown>) => JSON.stringify(parts);

const userAttached = (caller: McpToolAccess.LocalThreadCaller) =>
  caller.scope.claudeArtifacts === true
    ? caller.threads
        .getThreadRecords(caller.caller.id, ["messages"], { messageRoles: ["user"] })
        .pipe(
          Effect.mapError(unavailable),
          Effect.map(({ messages }) => attachedByUser(messages)),
        )
    : Effect.fail(refused(LABS_OFF));

const artifactsOf = Effect.fn("ClaudeArtifactTools.artifactsOf")(function* (
  caller: McpToolAccess.LocalThreadCaller,
  asked: string | undefined,
) {
  const accounts = McpInvocationContext.claudeArtifactAccounts(
    yield* (yield* ProviderRegistry.ProviderRegistry).getProviders,
    caller.scope.thread?.providerInstanceId,
  );
  if (accounts === undefined) {
    return yield* refused("This thread's provider has Claude's own artifact tools. Use those.");
  }
  const instanceId = asked ?? accounts.preferred;
  if (instanceId === undefined || !accounts.ids.some((id) => id === instanceId)) {
    return yield* refused(
      accounts.ids.length === 0
        ? "No signed-in provider here has artifacts. The user signs in to Claude with a Claude subscription in T3 Code's settings."
        : `Pass \`instanceId\`, one of: ${accounts.ids.join(", ")}.`,
    );
  }
  const instance = yield* (yield* ProviderInstanceRegistry.ProviderInstanceRegistry).getInstance(
    ProviderInstanceId.make(instanceId),
  );
  return instance?.artifacts ?? (yield* unavailable());
});

const spoken = <E extends { readonly detail: string }>(
  effect: Effect.Effect<{ readonly refused: boolean; readonly text: string }, E>,
) =>
  effect.pipe(
    Effect.mapError((error) => refused(error.detail)),
    Effect.flatMap((result) =>
      result.refused ? Effect.fail(refused(result.text)) : Effect.succeed({ text: result.text }),
    ),
  );

export const layer = McpToolAccess.toLayer(ClaudeArtifactToolkit, {
  t3_claude_artifact_read: McpToolAccess.actsAsLocalThread(
    "read the user's Claude Artifacts",
    Effect.fnUntraced(function* (input, caller) {
      const attached = yield* userAttached(caller);
      const record = attached.records.find(
        (r) => r.artifactId === input.artifact || r.url === input.artifact,
      );
      if (
        record === undefined &&
        !(PASTED_LINK.test(input.artifact) && attached.text.includes(input.artifact))
      ) {
        return yield* refused(NOT_ATTACHED);
      }
      const artifacts = yield* artifactsOf(caller, record?.instanceId ?? input.instanceId);
      return yield* spoken(
        artifacts.source({
          artifact: record?.artifactId ?? input.artifact,
          path: input.path,
          offset: input.offset,
          limit: input.limit,
        }),
      );
    }),
  ),
  t3_claude_artifact_edit: McpToolAccess.actsAsLocalThread(
    "change the user's Claude Artifacts",
    Effect.fnUntraced(function* (input, caller, check) {
      const record = (yield* userAttached(caller)).records.find(
        (r) => r.artifactId === input.artifactId,
      );
      if (record === undefined) return yield* refused(NOT_ATTACHED);
      const size = input.edits.reduce((n, e) => n + e.oldText.length + e.newText.length, 0);
      if (size > EDIT_MAX_CHARS) {
        return yield* refused(
          `Not edited: the edits come to ${size} characters, over the ${EDIT_MAX_CHARS} one call may carry.`,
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
            `Not edited: these edits are too long to show the user for approval, which takes ${APPROVAL_MAX_CHARS} characters. Send smaller edits, or the user can switch the thread to Full access.`,
          );
        }
        const state = editState(
          record.instanceId,
          input.artifactId,
          input.baseVersion,
          input.edits,
        );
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
        // Approval can wait minutes: recheck thread liveness, plan mode, and Labs before publishing.
        if ((yield* check).limits.interactionMode === "plan") {
          return yield* refused("Not edited: this thread is in plan mode, which changes nothing.");
        }
        const labsOn = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
          Effect.map((settings) => settings.claudeArtifactsEnabled),
          Effect.orElseSucceed(() => false),
        );
        if (!labsOn) return yield* refused(LABS_OFF);
      }
      return yield* spoken(artifacts.edit(input));
    }),
  ),
});
