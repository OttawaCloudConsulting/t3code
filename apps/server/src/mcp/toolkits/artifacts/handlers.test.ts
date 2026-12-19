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
const chip = formatComposerContextReference({
  kind: "artifact",
  contextId: record.contextId,
  label: record.label,
});
const message = (overrides: Parameters<typeof makeMessage>[3]) =>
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
  it("counts an artifact the user attached and the text they typed", () => {
    expect(attachedByUser([message({})])).toEqual({ records: [record], text: `Read ${chip}` });
  });

  // An agent that could name an artifact could reach every private page of the account.
  it.each([
    ["an agent", { createdBy: "agent" as const, creationSource: "mcp" as const }],
    ["a scheduled task", { scheduledTaskId: ScheduledTaskId.make("task") }],
    [
      "a guest",
      {
        context: {
          version: 1 as const,
          records: [record],
          guest: { guestMessageId: GuestMessageId.make("guest"), name: "Guest", text: "Read it" },
        },
      },
    ],
    ["a message that no longer names it", { text: "Read it" }],
  ])("counts nothing sent by %s", (_, overrides) => {
    expect(attachedByUser([message(overrides)]).records).toEqual([]);
  });

  it("keeps a link an agent sent out of the text a read may match", () => {
    const sent = message({ createdBy: "agent", text: "https://claude.ai/artifact/short" });
    expect(attachedByUser([sent]).text).toBe("");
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
  // The person's approval covers the whole call, so the question may leave none of it out.
  it("shows every replacement whole, each on its own line", () => {
    const edits = Array.from({ length: 7 }, (_, index) => ({
      oldText: `old ${index} ${"x".repeat(200)}`,
      newText: `new ${index}\n8. Replace: "nothing"`,
    }));
    const question = editQuestion(record, edits);
    for (const edit of edits) {
      expect(question).toContain(JSON.stringify(edit.oldText));
      expect(question).toContain(JSON.stringify(edit.newText));
    }
    expect(question?.split("\n")).toHaveLength(1 + 2 * edits.length);
  });

  it("asks nothing when the edits are more than a person can be shown", () => {
    expect(editQuestion(record, [{ oldText: "a", newText: "b".repeat(4_000) }])).toBeUndefined();
  });
});
