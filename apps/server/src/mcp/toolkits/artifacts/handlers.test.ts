import {
  type ArtifactContextRecord,
  ComposerContextId,
  EnvironmentId,
  GuestMessageId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { it as effectIt } from "@effect/vitest";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema } from "effect/ai";
import { describe, expect, it } from "vite-plus/test";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { makeMessage } from "../../../../testkit/PersistenceFixtures.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { ClaudeArtifactToolkit } from "./tools.ts";
import { attachedByUser, editConsent, editQuestion, layer } from "./handlers.ts";

const record: ArtifactContextRecord = {
  version: 1,
  kind: "artifact",
  contextId: ComposerContextId.make("artifact_claude_a1"),
  label: "Plan",
  instanceId: ProviderInstanceId.make("claude"),
  artifactId: "a1",
  title: "Plan",
  url: "https://claude.ai/artifact/short",
};
const chip = formatComposerContextReference(record);
const message = (overrides: Parameters<typeof makeMessage>[3] = {}) =>
  makeMessage(
    ThreadId.make("thread"),
    MessageId.make("message"),
    DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
    {
      role: "user",
      text: `Read ${chip}`,
      context: { version: 1, records: [record] },
      ...overrides,
    },
  );

describe("attachedByUser", () => {
  it("counts user-attached records and typed text, and excludes agent links", () => {
    expect(attachedByUser([message()])).toEqual({ records: [record], text: `Read ${chip}` });
    expect(attachedByUser([message({ createdBy: "agent", text: record.url })]).text).toBe("");
  });

  it.each([
    ["agent", { createdBy: "agent" as const, creationSource: "mcp" as const }],
    ["scheduled task", { scheduledTaskId: ScheduledTaskId.make("task") }],
    [
      "guest",
      {
        context: {
          version: 1 as const,
          records: [record],
          guest: { guestMessageId: GuestMessageId.make("guest"), name: "Guest", text: "Read it" },
        },
      },
    ],
    ["unreferenced text", { text: "Read it" }],
  ])("ignores %s", (_, overrides) => {
    expect(attachedByUser([message(overrides)]).records).toEqual([]);
  });
});

describe("editConsent", () => {
  it.each([
    ["full-access", "default", undefined, "none"],
    ["full-access", "default", "auto", "approval"],
    ["auto", "default", undefined, "approval"],
    ["approval-required", "default", undefined, "approval"],
    ["full-access", "plan", undefined, "refused"],
  ] as const)("%s / %s under ceiling %s: %s", (runtimeMode, interactionMode, ceiling, consent) => {
    expect(editConsent({ runtimeMode, interactionMode, ceiling })).toBe(consent);
  });
});

describe("editQuestion", () => {
  it("quotes every replacement whole on its own line and rejects oversized edits", () => {
    const edits = Array.from({ length: 7 }, (_, i) => ({
      oldText: `old ${i} ${"x".repeat(200)}`,
      newText: `new ${i}\n8. Replace: "nothing"`,
    }));
    const question = editQuestion(record, edits);
    for (const edit of edits) {
      expect(question).toContain(JSON.stringify(edit.oldText));
      expect(question).toContain(JSON.stringify(edit.newText));
    }
    expect(question?.split("\n")).toHaveLength(1 + 2 * edits.length);
    expect(editQuestion(record, [{ oldText: "a", newText: "b".repeat(4_000) }])).toBeUndefined();
  });
});

describe("Labs gate", () => {
  const threadId = ThreadId.make("thread-artifacts");
  const claudeProvider = {
    instanceId: ProviderInstanceId.make("claude"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    browsesArtifacts: true,
  };
  const makeLayer = (opts: {
    readonly flag?: boolean | undefined;
    readonly settingsOn?: boolean;
    readonly approval?: boolean;
  }) =>
    McpToolAccess.HandlersLayer.layer(layer).pipe(
      Layer.provideMerge(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-test"),
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session-test",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          ...(opts.flag === undefined ? {} : { claudeArtifacts: opts.flag }),
        }),
      ),
      Layer.provideMerge(
        Layer.succeed(ThreadManagement.ThreadManagementService, {
          getThreadShell: () =>
            Effect.succeed(
              liveThreadShell(threadId, opts.approval ? { runtimeMode: "approval-required" } : {}),
            ),
          getThreadRecords: () =>
            opts.flag
              ? Effect.succeed({ messages: [message()] })
              : Effect.die("read messages while Labs is off"),
        } as never),
      ),
      Layer.provideMerge(ProviderRegistryMock.layer(opts.flag ? [claudeProvider] : [])),
      Layer.provideMerge(
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: () =>
            opts.flag
              ? Effect.succeed({
                  enabled: true,
                  artifacts: {
                    list: Effect.die("unused"),
                    read: () => Effect.die("unused"),
                    source: () => Effect.die("unused"),
                    edit: () => Effect.die("edit called after Labs was turned off"),
                  },
                })
              : Effect.die("read provider while Labs is off"),
        } as never),
      ),
      Layer.provideMerge(
        ServerSettings.ServerSettingsService.layerTest(
          opts.settingsOn ? { claudeArtifactsEnabled: true } : {},
        ),
      ),
    );

  effectIt.effect.each([false, undefined] as const)(
    "refuses direct handler calls when scope.claudeArtifacts is %s",
    (flag) =>
      Effect.gen(function* () {
        const handlers = yield* ClaudeArtifactToolkit;
        const results = yield* handlers
          .handle("t3_claude_artifact_read", { artifact: "a1" })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(results.at(-1)).toMatchObject({
          isFailure: true,
          result: {
            code: "capability_denied",
            message: expect.stringContaining("Settings → Labs"),
          },
        });
      }).pipe(Effect.provide(makeLayer({ flag }))),
  );

  effectIt.effect("refuses a pending edit if Labs is turned off before approval finishes", () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const handlers = yield* ClaudeArtifactToolkit;
      let approvalState = "";
      let asked = false;
      const elicit = () => {
        asked = true;
        return settings
          .updateSettings({ claudeArtifactsEnabled: false })
          .pipe(Effect.as({ action: "accept" as const }));
      };
      const results = yield* handlers
        .handle("t3_claude_artifact_edit", {
          artifactId: "a1",
          baseVersion: "v1",
          edits: [{ oldText: "a", newText: "b" }],
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpClientInput.McpClientInput, {
            sessions: {
              areApprovalRequestsShown: () => Effect.succeed(true),
              recordApprovalRequest: (_tid: ThreadId, req: { readonly state: string }) => {
                approvalState = req.state;
                return Effect.succeed("req-1");
              },
              takeApprovalRequest: () => Effect.succeed({ approved: true, state: approvalState }),
              forgetApprovalRequest: () => Effect.void,
            },
          } as never),
          Effect.provideService(McpSchema.McpRequestContext, {
            clientCapabilities: { elicitation: { form: {} } },
          } as never),
          Effect.provideService(McpSchema.McpServerClient, {
            getClient: Effect.succeed({ elicit }),
          } as never),
        );
      expect(asked).toBe(true);
      expect(results.at(-1)).toMatchObject({
        isFailure: true,
        result: {
          code: "capability_denied",
          message: expect.stringContaining("Settings → Labs"),
        },
      });
    }).pipe(Effect.provide(makeLayer({ flag: true, settingsOn: true, approval: true }))),
  );
});
