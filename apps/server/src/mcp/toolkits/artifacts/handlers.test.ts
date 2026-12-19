import {
  type ArtifactContextRecord,
  ComposerContextId,
  GuestMessageId,
  MessageId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeMessage } from "../../../../testkit/PersistenceFixtures.ts";
import { attachedByUser, editConsent, editQuestion } from "./handlers.ts";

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
