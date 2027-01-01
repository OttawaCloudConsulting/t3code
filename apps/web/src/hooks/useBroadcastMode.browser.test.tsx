import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ComponentProps, ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { FileReadResult } from "../components/chat/FileReadResult";
import { FileSearchResults } from "../components/chat/FileSearchResults";
import { ShellCommandBlock } from "../components/chat/ShellCommandBlock";
import { SnapShotAccessibilityData } from "../components/chat/SnapShotAttachmentDetails";
import { V2ItemInspector } from "../components/chat/V2ItemInspector";
import { HighlightedSearchLine } from "../components/search/HighlightedSearchLine";
import { ThreadSearchMatchExcerpt } from "../components/ThreadSearchMatch";
import { MiddleTruncate } from "../components/ui/middle-truncate";
import { maskBroadcastText } from "./useBroadcastMode";

it("keeps composer chip labels separate from the prompt when masking prices", async () => {
  const editor = document.createElement("div");
  editor.className = "composer-tiptap";
  editor.contentEditable = "true";
  editor.innerHTML = '<p><span contenteditable="false"><button>1:07</button></span> </p>';
  document.body.append(editor);
  using _editor = { [Symbol.dispose]: () => editor.remove() };
  const stop = maskBroadcastText(document);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  const paragraph = editor.querySelector("p")!;
  const label = editor.querySelector("button")!;
  const prompt = paragraph.lastChild as Text;
  const masked = () =>
    Array.from(CSS.highlights.get("broadcast")!, (range) =>
      range.startContainer.textContent?.slice(range.startOffset, range.endOffset),
    );

  prompt.appendData("$");
  await Promise.resolve();
  expect(masked()).toEqual([]);
  paragraph.prepend("$");
  prompt.data = "25";
  await Promise.resolve();
  expect(masked()).toEqual([]);

  label.textContent = "demo@example.org";
  prompt.data = " $25";
  await Promise.resolve();
  expect(masked().sort()).toEqual(["$25", "demo@example.org"]);
});

it("masks pasted and streamed credentials without editing the underlying message", async () => {
  const editor = document.createElement("p");
  editor.contentEditable = "true";
  editor.textContent = "Contact demo@example.org";
  document.body.append(editor);
  using _editor = { [Symbol.dispose]: () => editor.remove() };
  const field = document.createElement("input");
  document.body.append(field);
  using _field = { [Symbol.dispose]: () => field.remove() };
  const stop = maskBroadcastText(document);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  const expectFieldMasked = (masked: boolean) =>
    vi.waitFor(() => expect(field.hasAttribute("data-broadcast-mask")).toBe(masked));
  field.setAttribute("value", "192.0.2.1");
  await expectFieldMasked(true);
  field.removeAttribute("value");
  await expectFieldMasked(false);
  field.value = "demo@example.org";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await expectFieldMasked(true);
  field.value = "public";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await expectFieldMasked(false);
  const expectMasked = (...expected: string[]) =>
    vi.waitFor(() => {
      const masked = Array.from(CSS.highlights.get("broadcast") ?? [], (range) =>
        range.startContainer.textContent?.slice(range.startOffset, range.endOffset),
      );
      expect(masked).toEqual(expected);
    });
  await expectMasked("demo@example.org");
  const text = document.createTextNode(" at 192.0.2.1");
  editor.append(text);
  await expectMasked("demo@example.org", "192.0.2.1");
  text.data = " sk-ant-api03-fakeSecret";
  await expectMasked("demo@example.org", "sk-ant-api03-fakeSecret");
  await vi.waitFor(() =>
    expect(editor.textContent).toBe("Contact demo@example.org sk-ant-api03-fakeSecret"),
  );
  const suffix = document.createElement("strong");
  suffix.textContent = "example.org";
  editor.replaceChildren("demo@", suffix);
  await expectMasked("demo@", "example.org");
  const preview = document.createElement("div");
  const shadow = preview.attachShadow({ mode: "open" });
  shadow.innerHTML = "<div data-line><span>file@</span><span>example.org</span></div>";
  editor.replaceWith(preview);
  await expectMasked("file@", "example.org");
  const price = document.createElement("span");
  const amount = document.createTextNode("12.50");
  price.append(amount, " USD");
  shadow.replaceChildren(price);
  await expectMasked("12.50", " USD");
  amount.data = "8.00";
  await expectMasked("8.00", " USD");
  shadow.textContent = "192.0.2.1";
  await expectMasked("192.0.2.1");
  preview.remove();
  await expectMasked();
});

// regression: syntax colors, search matches and truncation split a secret into elements, and each was
// checked alone
it.each<{ name: string; ui: ReactNode; split: string; masked: string }>([
  {
    name: "a command",
    ui: <ShellCommandBlock command="export API_KEY=abcdef123">{null}</ShellCommandBlock>,
    split: "[style*=color]",
    masked: "API_KEY=abcdef123",
  },
  {
    name: "a file the agent read",
    ui: (
      <FileReadResult
        excerpt={{ path: "deploy.sh", startLine: 1, lines: ["export API_KEY=abcdef123", "ls"] }}
        workspaceRoot={undefined}
      />
    ),
    split: "code [style*=color]",
    masked: "API_KEY=abcdef123",
  },
  {
    name: "a tool's JSON",
    ui: (
      <V2ItemInspector
        environmentId={EnvironmentId.make("local")}
        projectedItem={
          {
            item: {
              type: "dynamic_tool",
              status: "completed",
              input: { config: { apiKey: "abcdef123" } },
            },
          } as unknown as ComponentProps<typeof V2ItemInspector>["projectedItem"]
        }
      />
    ),
    split: "[style*=color]",
    masked: 'apiKey":"abcdef123',
  },
  {
    name: "an attachment's JSON",
    ui: (
      <SnapShotAccessibilityData details={{ format: "json", content: '{"apiKey": "abcdef123"}' }} />
    ),
    split: "[style*=color]",
    masked: 'apiKey": "abcdef123',
  },
  {
    name: "a line the agent found",
    ui: (
      <FileSearchResults
        pattern="API_KEY"
        workspaceRoot={undefined}
        results={[{ fileName: ".env", line: 1, preview: "API_KEY=abcdef123" }]}
      />
    ),
    split: "mark",
    masked: "API_KEY=abcdef123",
  },
  {
    name: "a project search result",
    ui: (
      <HighlightedSearchLine
        match={{
          path: "a.sh",
          lineNumber: 1,
          lineContent: "export API_KEY=abcdef123",
          matchRanges: [{ start: 7, end: 14 }],
        }}
        path="a.sh"
        theme="light"
      />
    ),
    split: "[style*=color]",
    masked: "API_KEY=abcdef123",
  },
  {
    name: "a thread search excerpt",
    ui: (
      <ThreadSearchMatchExcerpt
        match={{ source: "user", snippet: "Mail demo@example.org", query: "demo" }}
      />
    ),
    split: "mark",
    masked: "demo@example.org",
  },
  {
    name: "a shortened name",
    ui: <MiddleTruncate value="contact-demo@my-company.org" />,
    split: "span > span + span",
    masked: "contact-demo@my-company.org",
  },
])("masks a secret split across elements in $name", async ({ ui, split, masked }) => {
  const stop = maskBroadcastText(document);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  await using screen = await render(ui);
  await vi.waitFor(() => expect(screen.container.querySelector(split)).not.toBeNull());
  await vi.waitFor(() => {
    const ranges = Array.from(CSS.highlights.get("broadcast") ?? [], (range) =>
      range.startContainer.textContent?.slice(range.startOffset, range.endOffset),
    );
    expect(ranges.join("")).toBe(masked);
  });
});
