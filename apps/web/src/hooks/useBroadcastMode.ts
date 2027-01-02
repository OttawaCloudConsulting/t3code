import broadcastCss from "./broadcast.css?inline";
import { createBroadcastDetector, type BroadcastDetector } from "@t3tools/client-runtime/broadcast";
import { BROADCAST_GROUPS, broadcastPackTypes } from "@t3tools/client-runtime/broadcast-catalog";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { isElementOfAnyWindow, isShadowRootOfAnyWindow } from "~/lib/ownerWindow";
import { useLayoutEffect } from "react";
import { useClientSettings, useClientSettingsHydrated } from "./useSettings";

// Scan each chip separately so a recording's 1:07 and the next $ don't form a price.
const composerChip = '.composer-tiptap [contenteditable="false"]';
// The editor draws a code block's text in this element, then moves it into the <pre>.
const composerCode = ".composer-tiptap [data-node-view-content-react]";
// [data-broadcast-text] marks one text that is split into elements, such as syntax colors.
const textBlock = `p, .line, [data-line], li, td, th, h1, h2, h3, h4, h5, h6, blockquote, [data-broadcast-text], ${composerCode}, ${composerChip}`;
// Not [contenteditable]: dictation makes the composer read-only, and the mask must not change then.
const editor = ".ProseMirror";

// A longer code block is scanned line by line, because every streamed token scans the whole text.
const maxCodeBlockLength = 20_000;

interface TextPart {
  node: Node;
  start: number;
  end: number;
}

interface ScannedText {
  text: string;
  parts: TextPart[];
}

function inlineText(root: Node): ScannedText {
  const block = isElementOfAnyWindow(root) && root.matches(textBlock);
  const parts: TextPart[] = [];
  let text = "";
  function collect(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const start = text.length;
      text += node.nodeValue;
      parts.push({ node, start, end: text.length });
    } else if (node !== root && isElementOfAnyWindow(node) && (!block || node.matches(textBlock))) {
      // Outside rich text, join only adjacent text siblings. Nested blocks own their ranges.
      // A chip is not whitespace, which price patterns can span.
      text += block && node.matches(composerChip) ? "\uFFFC" : "\n";
    } else {
      for (let child = node.firstChild; child; child = child.nextSibling) collect(child);
    }
  }
  collect(root);
  return { text, parts };
}

/** Whether a `<pre>` holds `.line` elements. Checks only the first one: this runs for every text. */
function hasLines(pre: Element) {
  const first = pre.firstElementChild;
  const line = first?.localName === "code" ? first.firstElementChild : first;
  return line?.classList.contains("line") ?? false;
}

/** All lines of a code block as one text, or null when it is too long to scan as one. */
function codeBlockText(pre: Element): ScannedText | null {
  const parts: TextPart[] = [];
  let text = "";
  let atLineStart = true;
  function collect(node: Node): boolean {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue ?? "";
      if (!value) return true;
      const start = text.length;
      text += value;
      parts.push({ node, start, end: text.length });
      atLineStart = value.endsWith("\n");
      return text.length <= maxCodeBlockLength;
    }
    if (!atLineStart && isElementOfAnyWindow(node) && node.classList.contains("line")) {
      text += "\n";
      atLineStart = true;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (!collect(child)) return false;
    }
    return true;
  }
  return collect(pre) ? { text, parts } : null;
}

/** The pieces of `parts` inside `found`, with offsets in each piece's own text node. */
function locate(parts: TextPart[], found: ReturnType<BroadcastDetector>) {
  const next: TextPart[] = [];
  let index = 0;
  for (const [start, end] of found) {
    while (index < parts.length) {
      const part = parts[index]!;
      if (part.start >= end) break;
      if (part.end > start && part.end > part.start) {
        next.push({
          node: part.node,
          start: Math.max(0, start - part.start),
          end: Math.min(part.end, end) - part.start,
        });
      }
      if (part.end >= end) break;
      index++;
    }
  }
  return next;
}

/** The heading row and its texts. Merged headings do not line up with their columns. */
function readHeadings(table: HTMLTableElement) {
  const row = table.tHead?.rows[0] ?? table.rows[0];
  const cells = row ? Array.from(row.cells) : [];
  const usable = cells.every((cell) => cell.localName === "th" && cell.colSpan === 1);
  if (!usable) return { row: undefined, labels: [] };
  return { row, labels: cells.map((cell) => cell.textContent.trim()) };
}

/** Hides what `find` matches in `doc` until the returned function is called. */
export function maskBroadcastText(doc: Document, find: BroadcastDetector) {
  const view = doc.defaultView;
  if (!view) return;
  const { StaticRange } = view;
  const registry = view.CSS.highlights;
  const mask = registry && new view.Highlight();
  if (mask) {
    mask.priority = 2147483647;
    registry.set("broadcast", mask);
  }
  const sheet = new view.CSSStyleSheet();
  sheet.replaceSync(broadcastCss);
  const observers = new Map<Document | ShadowRoot, MutationObserver>();
  type MaskedRange = { range?: StaticRange; owner: Element | null };
  const ranges = new Map<Node, MaskedRange[]>();
  // An editor redraws an element whose attributes change, and the redraw is masked again. Only its
  // root may change, so the root is marked while this count of masked parts is above zero.
  const maskedEditors = new Map<Element, number>();
  const editorMarker = mask ? "data-broadcast-highlight" : "data-broadcast-mask";

  // Rich text and syntax highlighting can split a single credential across inline spans.
  const dirty = new Set<Node>();
  // Each changed code block with its changed lines, which are scanned alone if the block is long.
  const dirtyCode = new Map<Element, Set<Node>>();
  const wholeCode = new WeakSet<Element>();
  const dirtyTables = new Set<HTMLTableElement>();
  const headings = new WeakMap<Element, ReturnType<typeof readHeadings>>();
  function queue(container: Node | null) {
    if (!container) return;
    if (!isElementOfAnyWindow(container)) {
      dirty.add(container);
      return;
    }
    const block = container.closest(textBlock) ?? container;
    const table = container.closest("table");
    if (table) dirtyTables.add(table);
    const pre = container.closest("pre");
    if (pre && (hasLines(pre) || wholeCode.has(pre))) {
      let lines = dirtyCode.get(pre);
      if (!lines) dirtyCode.set(pre, (lines = new Set()));
      if (block.classList.contains("line")) {
        lines.add(block);
        return;
      }
    }
    dirty.add(block);
  }

  function clearRanges(root: Node) {
    for (const { range, owner } of ranges.get(root) ?? []) {
      if (range) mask?.delete(range);
      if (!owner) continue;
      const count = maskedEditors.get(owner);
      if (count === undefined) owner.removeAttribute("data-broadcast-highlight");
      else maskedEditors.set(owner, count - 1);
    }
    ranges.delete(root);
  }

  function addToEditor(host: Element) {
    maskedEditors.set(host, (maskedEditors.get(host) ?? 0) + 1);
  }

  function markEditors() {
    for (const [host, count] of maskedEditors) {
      host.toggleAttribute(editorMarker, count > 0);
      if (count === 0) maskedEditors.delete(host);
    }
  }

  function columnHeading(root: Node) {
    const cell = isElementOfAnyWindow(root)
      ? root.closest<HTMLTableCellElement>("td, th")
      : undefined;
    const row = cell?.closest("tr");
    const table = row?.closest("table");
    const heading = table && headings.get(table);
    if (!cell || !row || !heading?.labels.length || row === heading.row) return;
    if (Array.from(row.cells).some((other) => other.colSpan > 1)) return;
    return heading.labels[cell.cellIndex] || undefined;
  }

  function scan(root: Node, { text, parts }: ScannedText) {
    const label = columnHeading(root);
    const found = find(text, label ? { label } : undefined);
    if (!mask) {
      if (isElementOfAnyWindow(root) && wholeCode.has(root)) {
        const masked = new Set<Element | null | undefined>();
        for (const { node } of locate(parts, found))
          masked.add(node.parentElement?.closest(".line"));
        for (const line of root.querySelectorAll(".line"))
          line.toggleAttribute("data-broadcast-mask", masked.has(line));
      } else if (isElementOfAnyWindow(root) && !root.matches("input, textarea")) {
        const matched = found.length > 0;
        const host = matched ? root.closest(editor) : null;
        if (host) {
          addToEditor(host);
          ranges.set(root, [{ owner: host }]);
        } else if (!maskedEditors.has(root)) {
          root.toggleAttribute("data-broadcast-mask", matched);
        }
      }
      return;
    }
    const next = locate(parts, found);
    // Most tokens streamed into a code block leave its earlier masks where they are.
    const previous = ranges.get(root) ?? [];
    if (
      previous.length === next.length &&
      next.every(({ node, start, end }, at) => {
        const range = previous[at]!.range;
        return (
          range?.startContainer === node && range.startOffset === start && range.endOffset === end
        );
      })
    )
      return;
    clearRanges(root);
    if (!next.length) return;
    const host = isElementOfAnyWindow(root) ? root.closest(editor) : null;
    const painted = next.map(({ node, start, end }): MaskedRange => {
      const range = new StaticRange({
        startContainer: node,
        startOffset: start,
        endContainer: node,
        endOffset: end,
      });
      mask.add(range);
      const owner = node.parentElement ?? (isShadowRootOfAnyWindow(root) ? root.host : null);
      // Chips and code block headers are not editable, and the editor ignores changes in them.
      if (host && owner?.closest(`${editor}, [contenteditable="false"]`) === host) {
        addToEditor(host);
        return { range, owner: host };
      }
      owner?.toggleAttribute("data-broadcast-highlight", true);
      return { range, owner };
    });
    ranges.set(root, painted);
  }

  function flush() {
    for (const table of dirtyTables) {
      const before = headings.get(table);
      const after = readHeadings(table);
      headings.set(table, after);
      // The first time a table is seen, its cells are already queued.
      if (before && before.labels.join("\n") !== after.labels.join("\n")) {
        for (const row of table.rows) if (row !== after.row) visit(row);
      }
    }
    const code = new Map<Element, ScannedText>();
    for (const [pre, lines] of dirtyCode) {
      const content = pre.isConnected && hasLines(pre) ? codeBlockText(pre) : null;
      if (content) {
        code.set(pre, content);
        if (!wholeCode.has(pre)) pre.querySelectorAll(".line").forEach(clearRanges);
        wholeCode.add(pre);
      } else {
        for (const line of lines) dirty.add(line);
        if (wholeCode.delete(pre)) {
          clearRanges(pre);
          for (const line of pre.querySelectorAll(".line")) dirty.add(line);
        }
      }
    }
    for (const root of dirty) clearRanges(root);
    for (const root of dirty) {
      if (!root.isConnected) continue;
      // A line that moved into a block scanned as a whole belongs to that block now.
      if (isElementOfAnyWindow(root) && root.classList.contains("line")) {
        const pre = root.closest("pre");
        if (pre && wholeCode.has(pre)) continue;
      }
      scan(root, inlineText(root));
    }
    for (const [pre, content] of code) scan(pre, content);
    markEditors();
    dirty.clear();
    dirtyCode.clear();
    dirtyTables.clear();
  }

  function scanField(node: Node) {
    if (
      isElementOfAnyWindow(node) &&
      (node.localName === "input" || node.localName === "textarea") &&
      "value" in node &&
      typeof node.value === "string"
    ) {
      node.toggleAttribute("data-broadcast-mask", find(node.value).length > 0);
    }
  }
  function visit(root: Node) {
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let node: Node | null = root;
    while (node) {
      if (node.nodeType === Node.TEXT_NODE) queue(node.parentNode);
      else if (isElementOfAnyWindow(node)) {
        if (ranges.has(node)) dirty.add(node);
        scanField(node);
        const shadow = node.shadowRoot;
        if (shadow && node.isConnected && !observers.has(shadow)) observe(shadow);
        if (shadow && !node.isConnected && observers.has(shadow)) {
          disconnect(shadow);
          visit(shadow);
        }
      }
      node = walker.nextNode();
    }
  }
  function input(event: Event) {
    if (isElementOfAnyWindow(event.target)) scanField(event.target);
  }

  function onChanges(changes: MutationRecord[]) {
    for (const change of changes) {
      if (change.type === "characterData") queue(change.target.parentNode);
      else if (change.type === "attributes") scanField(change.target);
      else {
        queue(change.target);
        change.removedNodes.forEach(visit);
        change.addedNodes.forEach(visit);
        scanField(change.target);
      }
    }
    flush();
  }

  function observe(root: Document | ShadowRoot) {
    const observer = new MutationObserver(onChanges);
    observers.set(root, observer);
    root.adoptedStyleSheets.push(sheet);
    const container = root === doc ? doc.body : root;
    visit(container);
    observer.observe(container, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ["value", "type"],
    });
    root.addEventListener("input", input, true);
    // React blur handlers may restore an uncontrolled input's value without an input event.
    root.addEventListener("focusout", input);
  }

  function disconnect(root: Document | ShadowRoot) {
    observers.get(root)?.disconnect();
    observers.delete(root);
    root.adoptedStyleSheets = root.adoptedStyleSheets.filter((value) => value !== sheet);
    root.removeEventListener("input", input, true);
    root.removeEventListener("focusout", input);
    for (const field of root.querySelectorAll("[data-broadcast-mask]"))
      field.removeAttribute("data-broadcast-mask");
  }

  observe(doc);
  flush();
  return () => {
    for (const root of observers.keys()) disconnect(root);
    for (const root of ranges.keys()) clearRanges(root);
    markEditors();
    registry?.delete("broadcast");
  };
}

export function useBroadcastModeEnabled() {
  const hydrated = useClientSettingsHydrated();
  const enabled = useClientSettings((settings) => settings.broadcastMode);
  return !hydrated || enabled;
}

const allTypes = BROADCAST_GROUPS.flatMap((group) => group.types.map((type) => type.id));
let shared: { key: string; find: BroadcastDetector } | undefined;

/** One detector for every window, rebuilt only when what it looks for changes. */
function sharedDetector(types: typeof allTypes, words: ReadonlyArray<string>) {
  const key = JSON.stringify([types, words]);
  if (shared?.key !== key) {
    shared = { key, find: createBroadcastDetector(new Set(types), words) };
  }
  return shared.find;
}

function selectDetector(settings: ClientSettings) {
  if (!settings.broadcastMode) return null;
  const locked = broadcastPackTypes(settings.broadcastPacks);
  return sharedDetector(
    allTypes.filter((type) => locked.has(type) || settings.broadcastTypes.includes(type)),
    settings.broadcastWords,
  );
}

// Until the saved choices are known, hide every type.
const selectEverything = () => sharedDetector(allTypes, []);

export function useBroadcastMode(view: Window) {
  const hydrated = useClientSettingsHydrated();
  const find = useClientSettings(hydrated ? selectDetector : selectEverything);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register highlights in each window before it paints
  useLayoutEffect(() => (find ? maskBroadcastText(view.document, find) : undefined), [find, view]);
  return find !== null;
}
