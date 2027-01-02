import "~/index.css";

import { createBroadcastDetector, type BroadcastDetector } from "@t3tools/client-runtime/broadcast";
import { broadcastPackTypes } from "@t3tools/client-runtime/broadcast-catalog";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ComponentProps, ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { FileReadResult } from "../components/chat/FileReadResult";
import { FileSearchResults } from "../components/chat/FileSearchResults";
import { ShellCommandBlock } from "../components/chat/ShellCommandBlock";
import { SnapShotAccessibilityData } from "../components/chat/SnapShotAttachmentDetails";
import { V2ItemInspector } from "../components/chat/V2ItemInspector";
import VirtualTablePreview from "../components/files/VirtualTablePreview";
import { HighlightedSearchLine } from "../components/search/HighlightedSearchLine";
import { ThreadSearchMatchExcerpt } from "../components/ThreadSearchMatch";
import { MiddleTruncate } from "../components/ui/middle-truncate";
import { maskBroadcastText, setBroadcastFileContents } from "./useBroadcastMode";

const findBasic = createBroadcastDetector(broadcastPackTypes(["basic"]), []);

const maskedTexts = () =>
  Array.from(CSS.highlights.get("broadcast") ?? [], (range) =>
    range.startContainer.textContent?.slice(range.startOffset, range.endOffset),
  );

it("keeps composer chip labels separate from the prompt when masking prices", async () => {
  const editor = document.createElement("div");
  editor.className = "composer-tiptap";
  editor.contentEditable = "true";
  editor.innerHTML = '<p><span contenteditable="false"><button>1:07</button></span> </p>';
  document.body.append(editor);
  using _editor = { [Symbol.dispose]: () => editor.remove() };
  const stop = maskBroadcastText(document, findBasic);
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
  const stop = maskBroadcastText(document, findBasic);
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
    name: "a command of several lines",
    ui: (
      <ShellCommandBlock command={"cat <<EOF\npassword:\n  abc123-def\nEOF"}>
        {null}
      </ShellCommandBlock>
    ),
    split: "[style*=color]",
    masked: "password:\n  abc123-def",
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
  const stop = maskBroadcastText(document, findBasic);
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

it("finds table cells by their column heading, also when the heading changes", async () => {
  const find: BroadcastDetector = (text, context) =>
    context?.label === "Patient" ? [[0, text.length]] : [];
  const host = document.createElement("div");
  host.innerHTML = `<table><thead><tr><th>Patient</th><th>Visits</th></tr></thead>
    <tbody><tr><td>Ann</td><td>3</td></tr><tr><td colspan="2">Total</td></tr></tbody></table>`;
  document.body.append(host);
  using _host = { [Symbol.dispose]: () => host.remove() };
  const stop = maskBroadcastText(document, find);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  expect(maskedTexts()).toEqual(["Ann"]);

  const [first, second] = host.querySelectorAll("th");
  first!.firstChild!.nodeValue = "Visits";
  second!.textContent = "Patient";
  await vi.waitFor(() => expect(maskedTexts()).toEqual(["3"]));

  const head = host.querySelector("thead")!;
  head.remove();
  await vi.waitFor(() => expect(maskedTexts()).toEqual([]));
  host.querySelector("table")!.prepend(head);
  await vi.waitFor(() => expect(maskedTexts()).toEqual(["3"]));
});

it.each([true, false])(
  "finds a secret that spans lines of a code block (CSS highlights: %s)",
  async (highlights) => {
    const find: BroadcastDetector = (text) =>
      Array.from(text.matchAll(/BEGIN[^]*?END/g), (match) => [
        match.index,
        match.index + match[0].length,
      ]);
    using _highlights = highlights ? undefined : vi.spyOn(CSS, "highlights", "get");
    _highlights?.mockReturnValue(undefined as never);
    const masked = () =>
      highlights
        ? maskedTexts().filter((text) => text !== "\n")
        : Array.from(
            document.querySelectorAll(".line[data-broadcast-mask]"),
            (line) => line.textContent,
          );
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    pre.append(code);
    const addLine = (text: string) => {
      const line = document.createElement("span");
      line.className = "line";
      const token = document.createElement("span");
      token.textContent = text;
      line.append(token);
      if (code.firstChild) code.append("\n");
      code.append(line);
      return line;
    };
    addLine("key:");
    addLine("BEGIN");
    document.body.append(pre);
    using _pre = { [Symbol.dispose]: () => pre.remove() };
    const stop = maskBroadcastText(document, find);
    using _mask = { [Symbol.dispose]: () => stop?.() };
    expect(masked()).toEqual([]);

    addLine("abc");
    const end = addLine("END");
    await vi.waitFor(() => expect(masked()).toEqual(["BEGIN", "abc", "END"]));

    // A long block is scanned line by line.
    const long = addLine(`BEGIN${"x".repeat(20_000)}END`);
    await vi.waitFor(() => expect(masked()).toEqual([long.textContent]));
    long.remove();
    await vi.waitFor(() => expect(masked()).toEqual(["BEGIN", "abc", "END"]));
    end.remove();
    await vi.waitFor(() => expect(masked()).toEqual([]));
  },
);

it("finds a table's heading in a file view, also when only later rows are mounted", async () => {
  const host = document.createElement("div");
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = "<pre><code><div data-content></div></code></pre>";
  const rows = shadow.querySelector("[data-content]")!;
  const lines = ["Holder,CVV", "Ann Lee,123", "Bo Ray,456", "", "Rooms,Count", "North Wing,789"];
  const mount = (from: number, to: number) =>
    rows.replaceChildren(
      ...lines.slice(from - 1, to).map((line, index) => {
        const row = document.createElement("div");
        row.setAttribute("data-line", String(from + index));
        row.textContent = line || "\n";
        return row;
      }),
    );
  setBroadcastFileContents(host, lines.join("\n"));
  mount(1, 6);
  document.body.append(host);
  using _host = { [Symbol.dispose]: () => host.remove() };
  const find = createBroadcastDetector(broadcastPackTypes(["pci"]), []);
  const stop = maskBroadcastText(document, find);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  expect(maskedTexts().sort()).toEqual(["123", "456", "Ann Lee", "Bo Ray"]);
  mount(3, 6);
  await vi.waitFor(() => expect(maskedTexts().sort()).toEqual(["456", "Bo Ray"]));
  rows.replaceChildren();
  host.remove();
  await vi.waitFor(() => expect(maskedTexts()).toEqual([]));
});

it("hides a name in text that was already on the page before its label", async () => {
  const note = document.createElement("p");
  note.textContent = "Ann Lee called.";
  document.body.append(note);
  using _note = { [Symbol.dispose]: () => note.remove() };
  const find = createBroadcastDetector(broadcastPackTypes(["hipaa"]), []);
  const stop = maskBroadcastText(document, find);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  expect(maskedTexts()).toEqual([]);
  const record = document.createElement("p");
  record.textContent = "Patient: Ann Lee";
  using _record = { [Symbol.dispose]: () => record.remove() };
  note.after(record);
  await vi.waitFor(() => expect(maskedTexts()).toEqual(["Ann Lee", "Ann Lee"]));
});

it("finds cells of a CSV table by their column heading", async () => {
  const find = createBroadcastDetector(broadcastPackTypes(["pci"]), []);
  const stop = maskBroadcastText(document, find);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  const rows = [
    ["Order", "Cardholder", "CVV"],
    ["1000", "Ann Lee", "123"],
  ];
  await using _screen = await render(
    <div className="flex h-60 w-200 flex-col">
      <VirtualTablePreview
        name="orders.csv"
        count={2}
        columns={3}
        header={rows[0]}
        getRows={() => rows}
      />
    </div>,
  );
  await vi.waitFor(() => expect(maskedTexts().sort()).toEqual(["123", "Ann Lee"]));
});
