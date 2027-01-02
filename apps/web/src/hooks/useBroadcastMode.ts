import broadcastCss from "./broadcast.css?inline";
import {
  createBroadcastDetector,
  createNameMemory,
  type BroadcastDetector,
  type BroadcastRanges,
  type BroadcastScan,
} from "@t3tools/client-runtime/broadcast";
import { BROADCAST_GROUPS, broadcastPackTypes } from "@t3tools/client-runtime/broadcast-catalog";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { isElementOfAnyWindow, isShadowRootOfAnyWindow } from "~/lib/ownerWindow";
import { useLayoutEffect } from "react";
import { useEnvironmentIdentities } from "~/state/environments";
import { useClientSettings, useClientSettingsHydrated } from "./useSettings";

// Scan each chip separately so a recording's 1:07 and the next $ don't form a price.
const composerChip = '.composer-tiptap [contenteditable="false"]';
// The editor draws a code block's text in this element, then moves it into the <pre>.
const composerCode = ".composer-tiptap [data-node-view-content-react]";
// [data-broadcast-text] marks one text that is split into elements, such as syntax colors.
const tags = "p, li, td, th, h1, h2, h3, h4, h5, h6, blockquote";
const marked = `.line, [data-line], [data-broadcast-text], ${composerCode}, ${composerChip}`;
const textBlock = `${tags}, ${marked}`;
// What a text inside it is read with.
const surrounding = "table, pre, [data-content]";
// Most elements are none of these, which their name and attributes tell without a selector.
const notableTags = new Set([...tags.split(", "), "table", "pre", "input", "textarea"]);
const notableMarks = `${marked}, [data-content]`;
const isNotable = (element: Element) =>
  notableTags.has(element.localName) || (element.hasAttributes() && element.matches(notableMarks));
// Not [contenteditable]: dictation makes the composer read-only, and the mask must not change then.
const editor = ".ProseMirror";

// A longer code block is scanned line by line, because every streamed token scans the whole text.
const maxCodeBlockLength = 20_000;

/** A part of a text: a text node, or an element with all the text in it. */
interface Piece {
  node: Node;
  start: number;
  length: number;
}

interface ScannedText {
  text: string;
  pieces: Piece[];
}

interface TextPart {
  node: Node;
  start: number;
  end: number;
}

// For nodes of the page. Unlike the check for a value of any kind, this has to be fast.
const isElement = (node: Node): node is Element => node.nodeType === Node.ELEMENT_NODE;

/** What is known of `root` saves a search: a simple block has no other inside, one alone is in none. */
function inlineText(root: Node, isSimple: boolean, isAlone: boolean): ScannedText {
  const block = isSimple || (!isAlone && isElement(root) && root.matches(textBlock));
  if (block && (isSimple || !(root as Element).querySelector(textBlock))) {
    const text = root.textContent!;
    return { text, pieces: [{ node: root, start: 0, length: text.length }] };
  }
  const pieces: Piece[] = [];
  let text = "";
  function collect(node: Node) {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === Node.TEXT_NODE) {
        const value = child.nodeValue!;
        pieces.push({ node: child, start: text.length, length: value.length });
        text += value;
      } else if (!isElement(child)) continue;
      // Outside rich text, join only adjacent text siblings. Nested blocks own their ranges.
      // A chip is not whitespace, which price patterns can span.
      else if (!block) text += "\n";
      else if (child.matches(textBlock)) text += child.matches(composerChip) ? "\uFFFC" : "\n";
      else collect(child);
    }
  }
  collect(root);
  return { text, pieces };
}

const isLine = (node: Node) => isElement(node) && node.classList.contains("line");

/** Whether a `<pre>` holds `.line` elements. Checks only the first one: this runs for every text. */
function hasLines(pre: Element) {
  const first = pre.firstElementChild;
  const line = first?.localName === "code" ? first.firstElementChild : first;
  return line?.classList.contains("line") ?? false;
}

/** A code block whose lines are scanned together, unless it is too long for that. */
interface CodeBlock extends ScannedText {
  isWhole: boolean;
}

/** Calls `add` for each line and each text outside the lines, until it returns false. */
function everyCodePart(node: Node, add: (part: Node) => boolean): boolean {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    const isPart = child.nodeType === Node.TEXT_NODE ? child.nodeValue : isLine(child);
    if (isPart ? !add(child) : !everyCodePart(child, add)) return false;
  }
  return true;
}

/**
 * Updates the text of a code block after the `changed` nodes did, and returns whether it is short
 * enough to scan as one. A streamed token changes the last line, so the text before that is kept.
 */
function readCodeBlock(pre: Element, block: CodeBlock, changed: ReadonlySet<Node>) {
  const { pieces } = block;
  const isSameLines = block.isWhole && Array.from(changed).every(isLine);
  let text = block.text;
  let kept: number | undefined = 0;
  function keepFirst(count: number) {
    const last = pieces[count - 1];
    text = text.slice(0, last ? last.start + last.length : 0);
    pieces.length = count;
    kept = undefined;
  }
  function add(node: Node) {
    const isText = node.nodeType === Node.TEXT_NODE;
    if (kept !== undefined) {
      const piece = pieces[kept];
      if (piece?.node === node && !changed.has(node)) {
        const end = piece.start + piece.length;
        if (!isText || text.slice(piece.start, end) === node.nodeValue) {
          kept++;
          return end <= maxCodeBlockLength;
        }
      }
      keepFirst(kept);
    }
    const value = isText ? node.nodeValue! : node.textContent!;
    // A line starts on a new line, and so does text right after one.
    const isNewLine = isText ? value[0] !== "\n" && isLine(pieces.at(-1)?.node ?? node) : true;
    if (isNewLine && text && !text.endsWith("\n")) text += "\n";
    pieces.push({ node, start: text.length, length: value.length });
    text += value;
    return text.length <= maxCodeBlockLength;
  }
  if (isSameLines) {
    let first = pieces.length;
    for (let left = changed.size; left && first;) if (changed.has(pieces[--first]!.node)) left--;
    const nodes = pieces.slice(first).map((piece) => piece.node);
    keepFirst(first);
    nodes.every(add);
  } else everyCodePart(pre, add);
  if (kept !== undefined) keepFirst(kept);
  block.text = text;
  return text.length <= maxCodeBlockLength;
}

/** The text nodes inside `found`, with offsets in each one's own text. */
function locate(pieces: Piece[], found: BroadcastRanges) {
  const parts: TextPart[] = [];
  let index = -1;
  let walker: TreeWalker | undefined;
  let node: Node | null = null;
  let from = 0;
  let to = 0;
  /** Goes to the next text node, past the pieces that end before `start`. */
  function advance(start: number) {
    for (;;) {
      const next = pieces[index + 1];
      if (walker && !(next && next.start <= start)) {
        node = walker.nextNode();
        if (node) break;
      }
      if (!next) return false;
      index++;
      while (index + 1 < pieces.length && pieces[index + 1]!.start <= start) index++;
      const piece = pieces[index]!;
      to = piece.start;
      walker = undefined;
      node = piece.node;
      if (node.nodeType === Node.TEXT_NODE) break;
      walker = node.ownerDocument!.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    }
    from = to;
    to += node!.nodeValue!.length;
    return true;
  }
  for (const [start, end] of found) {
    while (to <= start && advance(start));
    while (from < end && to > start) {
      if (to > from)
        parts.push({
          node: node!,
          start: Math.max(0, start - from),
          end: Math.min(to, end) - from,
        });
      if (to >= end || !advance(start)) break;
    }
  }
  return parts;
}

// A Markdown table's fence, heading and divider.
const maxLinesAbove = 3;

interface FileContents {
  text: string;
  /** Where each line's paragraph starts, and where the line does, up to the last line asked for. */
  paragraphs: number[];
  starts: number[];
}
const fileContents = new WeakMap<Element, FileContents>();

/**
 * Gives a file view's whole text to Broadcast mode. The view mounts only the rows near the
 * viewport, so a table's heading can be missing from the page.
 */
export function setBroadcastFileContents(host: Element, contents: string | undefined) {
  if (contents === undefined) fileContents.delete(host);
  else if (fileContents.get(host)?.text !== contents)
    fileContents.set(host, { text: contents, paragraphs: [0], starts: [0] });
}

/** The first lines of the paragraph that continues at line `number`, which starts at 1. */
function linesAbove({ text, paragraphs, starts }: FileContents, number: number) {
  while (starts.length < number) {
    const start = starts.at(-1)!;
    const end = text.indexOf("\n", start);
    if (end < 0) break;
    const blank = end === start || (end === start + 1 && text[start] === "\r");
    starts.push(end + 1);
    paragraphs.push(blank ? end + 1 : paragraphs.at(-1)!);
  }
  const line = Math.max(0, Math.min(number, starts.length) - 1);
  const lines: string[] = [];
  let start = paragraphs[line]!;
  while (start < starts[line]! && lines.length < maxLinesAbove) {
    const end = text.indexOf("\n", start);
    lines.push(text.slice(start, end).trimEnd());
    start = end + 1;
  }
  return lines;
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
  const memory = createNameMemory(find);
  let newNames: string[] = [];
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
  type MaskedRange = { range?: StaticRange; parent?: Node | null; owner: Element | null };
  /** What is known of each text on the page. */
  interface KnownText {
    text: string;
    scan: BroadcastScan | undefined;
    /** The editor it is in, if anything is masked. */
    host: Element | null;
    masked: MaskedRange[];
    /** Whether nothing around it decides how it is read. That holds until it moves. */
    isAlone: boolean;
  }
  const known = new Map<Node, KnownText>();
  const fields = new Set<Element>();
  // How many masked parts each element has. It is marked while there are any. An editor redraws an
  // element whose attributes change, and the redraw is masked again, so there only the root is.
  const maskCounts = new WeakMap<Element, number>();
  const changedCounts = new Set<Element>();
  const marker = mask ? "data-broadcast-highlight" : "data-broadcast-mask";

  // Rich text and syntax highlighting can split a single credential across inline spans.
  const dirty = new Set<Node>();
  // Blocks among those without another block inside, which need not be searched for one.
  const simpleBlocks = new Set<Node>();
  // Each changed code block with what changed in it, which is scanned alone if the block is long.
  const dirtyCode = new Map<Element, Set<Node>>();
  const codeBlocks = new WeakMap<Element, CodeBlock>();
  // New code blocks without anything in them that was scanned alone before.
  const freshCode = new Set<Element>();
  let anyTable = false;
  const dirtyTables = new Set<HTMLTableElement>();
  // File and diff views draw each line as its own row. A row keeps the lines that head its table.
  const dirtyRows = new Set<Element>();
  const rowHeadings = new WeakMap<Element, readonly string[]>();
  // Whether a row has merged cells. Read once for all cells that changed together.
  const mergedRows = new Map<Element, boolean>();
  const headings = new WeakMap<Element, ReturnType<typeof readHeadings>>();

  /** The elements around a text that decide how it is read. */
  interface Surroundings {
    /** The text it belongs to. In a code block that is scanned as a whole, only one inside that. */
    block: Element | null;
    /** The code block whose lines are scanned together. */
    code: Element | null;
  }
  const nothing: Surroundings = { block: null, code: null };
  // While changes are handled, nothing else can change the page.
  const queued = new Map<Node, Surroundings>();

  function addTable(table: HTMLTableElement) {
    anyTable = true;
    dirtyTables.add(table);
  }

  const readsLines = (pre: Element) => hasLines(pre) || codeBlocks.has(pre);

  /** Queues the text that is directly in `container`. */
  function queueText(container: Node, { block, code }: Surroundings) {
    // It was a text of its own before it moved into the block, and it is still read as one too.
    if (block && block !== container && known.has(container)) dirty.add(container);
    if (code) {
      let changed = dirtyCode.get(code);
      if (!changed) dirtyCode.set(code, (changed = new Set()));
      const line = block?.closest(".line");
      if (line) changed.add(line);
      if (!block || line === block) return void changed.add(block ?? container);
    }
    dirty.add(block ?? container);
  }

  function queue(container: Node | null): Surroundings {
    if (!container) return nothing;
    const before = queued.get(container);
    if (before) return before;
    let around = nothing;
    const text = known.get(container);
    if (!text?.isAlone && isElement(container)) {
      let table: Element | undefined;
      let rows: Element | undefined;
      let pre: Element | undefined;
      let outer = container.closest(surrounding);
      while (outer) {
        if (outer.localName === "table") table ??= outer;
        else if (outer.localName === "pre") pre ??= outer;
        if (outer.hasAttribute("data-content")) rows ??= outer;
        outer = outer.parentElement && outer.parentElement.closest(surrounding);
      }
      if (table) addTable(table as HTMLTableElement);
      if (rows) dirtyRows.add(rows);
      let block = container.closest(textBlock);
      const code = pre && readsLines(pre) ? pre : null;
      if (code && block?.contains(code)) {
        // It had this text before the lines were there.
        if (known.has(block)) dirty.add(block);
        block = null;
      }
      around = { block, code };
      if (text) text.isAlone = !(block || table || rows || pre);
    }
    queued.set(container, around);
    queueText(container, around);
    return around;
  }

  function countMask(owner: Element, change: 1 | -1) {
    maskCounts.set(owner, (maskCounts.get(owner) ?? 0) + change);
    changedCounts.add(owner);
  }

  function release({ range, owner }: MaskedRange) {
    if (range) mask?.delete(range);
    if (owner) countMask(owner, -1);
  }

  /** Removes the masks of a text that is gone, or that another one includes now. */
  function drop(root: Node) {
    known.get(root)?.masked.forEach(release);
    known.delete(root);
    if (!isElement(root)) return;
    codeBlocks.delete(root);
    if (!mask && !maskCounts.get(root)) root.removeAttribute(marker);
  }

  function markElements() {
    for (const owner of changedCounts) owner.toggleAttribute(marker, maskCounts.get(owner)! > 0);
    changedCounts.clear();
  }

  function columnHeading(root: Node) {
    if (!isElement(root)) return;
    // A table drawn without <table> names each cell's column itself.
    const named = root.getAttribute("data-broadcast-label");
    if (named) return named;
    if (!anyTable) return;
    const cell = root.closest<HTMLTableCellElement>("td, th");
    const row = cell?.closest("tr");
    const table = row?.closest("table");
    const heading = table && headings.get(table);
    if (!cell || !row || !heading?.labels.length || row === heading.row) return;
    let isMerged = mergedRows.get(row);
    if (isMerged === undefined)
      mergedRows.set(row, (isMerged = Array.from(row.cells).some((other) => other.colSpan > 1)));
    if (isMerged) return;
    return heading.labels[cell.cellIndex] || undefined;
  }

  /** Gives each row of a file or diff the first lines of its paragraph. */
  function readRowHeadings(rows: Element) {
    const root = rows.getRootNode();
    const contents = isShadowRootOfAnyWindow(root) ? fileContents.get(root.host) : undefined;
    let above: readonly string[] | undefined;
    const children = Array.from(rows.children);
    for (const [index, row] of children.entries()) {
      if (row.hasAttribute("data-separator")) {
        above = [];
        continue;
      }
      if (!row.hasAttribute("data-line")) continue;
      const text = row.textContent.trimEnd();
      if (!above && contents !== undefined)
        above = linesAbove(contents, Number(row.getAttribute("data-line")));
      // A diff does not hold its whole text, so its rows pass on what they knew before scrolling.
      if (!above) {
        for (const next of children.slice(index)) {
          if (next.hasAttribute("data-separator") || !next.textContent.trim()) break;
          above = rowHeadings.get(next);
          if (above) break;
        }
        above ??= [];
      }
      if (!text) above = [];
      const before = rowHeadings.get(row);
      if (before !== above) {
        if ((before ?? []).join("\n") !== above.join("\n")) dirty.add(row);
        rowHeadings.set(row, above);
      }
      if (text && above.length < maxLinesAbove) above = [...above, text];
    }
  }

  /** Scans every text that may hold a name that was just learned. */
  function queueNewNames() {
    const words = newNames.map((name) =>
      name
        .split(" ", 1)[0]!
        .replace(/[^\p{L}\p{N}]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`),
    );
    const anyWord = new RegExp(words.join("|"), "iu");
    newNames = [];
    for (const [root, { text, scan }] of known) {
      if (scan?.version === memory.version) continue;
      if (anyWord.test(text)) queue(root);
    }
    fields.forEach(scanField);
  }

  /** Finds what to hide in a text that changed. */
  function scan(root: Node, { text, pieces }: ScannedText): TextPart[] {
    let before = known.get(root);
    if (!text && !before) return [];
    if (!before)
      known.set(root, (before = { text, scan: undefined, host: null, masked: [], isAlone: false }));
    const label = columnHeading(root);
    const above = isElement(root) ? rowHeadings.get(root) : undefined;
    const scan = memory.find(
      text,
      { ...(label && { label }), ...(above?.length && { above: above.join("\n") }) },
      before.scan,
    );
    before.text = text;
    before.scan = scan;
    newNames.push(...scan.added);
    return scan.ranges.length ? locate(pieces, scan.ranges) : [];
  }

  /** Marks the elements that have something to hide, in a browser without highlights. */
  function paintElements(root: Node, parts: TextPart[]) {
    const text = known.get(root);
    text?.masked.splice(0).forEach(release);
    if (!isElement(root)) return;
    if (codeBlocks.get(root)?.isWhole) {
      const masked = new Set<Element>();
      let outside = false;
      for (const { node } of parts) {
        const line = node.parentElement?.closest(".line");
        if (line) masked.add(line);
        else outside ||= node.nodeValue!.trim() !== "";
      }
      for (const line of root.querySelectorAll(".line"))
        line.toggleAttribute(marker, masked.has(line));
      root.toggleAttribute(marker, outside);
    } else if (!root.matches("input, textarea")) {
      const host = parts.length ? root.closest(editor) : null;
      if (host) {
        countMask(host, 1);
        text?.masked.push({ owner: host });
      } else if (!maskCounts.get(root)) {
        root.toggleAttribute("data-broadcast-mask", parts.length > 0);
      }
    }
  }

  /** Masks `parts` of `root`. Most changes leave the earlier masks in a text where they are. */
  function paint(root: Node, parts: TextPart[]) {
    const before = known.get(root);
    if (!before || (!parts.length && !before.masked.length)) return;
    const host = parts.length && isElement(root) ? root.closest(editor) : null;
    const old = before.masked;
    const isSame = (part: TextPart, { range, parent }: MaskedRange) =>
      range!.startContainer === part.node &&
      range!.startOffset === part.start &&
      range!.endOffset === part.end &&
      parent === part.node.parentNode;
    const most = before.host === host ? Math.min(old.length, parts.length) : 0;
    let first = 0;
    while (first < most && isSame(parts[first]!, old[first]!)) first++;
    let last = 0;
    while (last < most - first && isSame(parts.at(-1 - last)!, old.at(-1 - last)!)) last++;
    before.host = host;
    const added = parts.slice(first, parts.length - last).map(({ node, start, end }) => {
      const range = new StaticRange({
        startContainer: node,
        startOffset: start,
        endContainer: node,
        endOffset: end,
      });
      mask!.add(range);
      const parent = node.parentNode;
      let owner = node.parentElement ?? (isShadowRootOfAnyWindow(root) ? root.host : null);
      // Chips and code block headers are not editable, and the editor ignores changes in them.
      if (host && owner?.closest(`${editor}, [contenteditable="false"]`) === host) owner = host;
      if (owner) countMask(owner, 1);
      return { range, parent, owner };
    });
    old.splice(first, old.length - first - last, ...added).forEach(release);
  }

  function flush() {
    for (const table of dirtyTables) {
      const before = headings.get(table);
      const after = readHeadings(table);
      headings.set(table, after);
      // The first time a table is seen, its cells are already queued.
      if (before && before.labels.join("\n") !== after.labels.join("\n")) {
        for (const row of table.rows)
          if (row !== after.row) for (const cell of row.cells) visit(cell, queue(row));
      }
    }
    for (const rows of dirtyRows) if (rows.isConnected) readRowHeadings(rows);
    const scanned = new Map<Node, TextPart[]>();
    const code = new Map<Element, CodeBlock>();
    for (const [pre, changed] of dirtyCode) {
      let block = codeBlocks.get(pre);
      if (pre.isConnected && hasLines(pre)) {
        if (!block) codeBlocks.set(pre, (block = { isWhole: false, text: "", pieces: [] }));
        if (readCodeBlock(pre, block, changed)) {
          code.set(pre, block);
          for (const text of changed) if (text !== pre) drop(text);
          // Its lines and the text around them were scanned alone.
          if (!block.isWhole && !freshCode.has(pre))
            for (const inner of pre.querySelectorAll("*")) if (known.has(inner)) drop(inner);
          block.isWhole = true;
          continue;
        }
      } else codeBlocks.delete(pre);
      if (block?.isWhole) {
        drop(pre);
        visit(pre, queue(pre.parentNode));
      }
      for (const text of changed) {
        const outer = isElement(text) && text.closest(textBlock);
        dirty.add(outer || text);
        if (outer && outer !== text) drop(text);
      }
    }
    for (const root of dirty) {
      // A line that moved into a block scanned as a whole belongs to that block now.
      const isAlone = known.get(root)?.isAlone ?? false;
      const pre = !isAlone && isLine(root) && (root as Element).closest("pre");
      if (!root.isConnected || (pre && codeBlocks.get(pre)?.isWhole)) drop(root);
      else scanned.set(root, scan(root, inlineText(root, simpleBlocks.has(root), isAlone)));
    }
    for (const [pre, content] of code) scanned.set(pre, scan(pre, content));
    for (const [root, parts] of scanned) (mask ? paint : paintElements)(root, parts);
    markElements();
    dirty.clear();
    simpleBlocks.clear();
    dirtyCode.clear();
    freshCode.clear();
    dirtyTables.clear();
    dirtyRows.clear();
    queued.clear();
    mergedRows.clear();
    if (newNames.length) {
      queueNewNames();
      flush();
    }
  }

  function scanField(node: Node) {
    if (
      isElementOfAnyWindow(node) &&
      (node.localName === "input" || node.localName === "textarea") &&
      "value" in node &&
      typeof node.value === "string"
    ) {
      fields.add(node);
      const { ranges: found, added } = memory.find(node.value);
      newNames.push(...added);
      node.toggleAttribute("data-broadcast-mask", found.length > 0);
    }
  }

  /** Queues all text in a part of the page that is new. `around` is for the text around it. */
  function visit(root: Node, around: Surroundings) {
    if (!isElement(root) && !isShadowRootOfAnyWindow(root)) return;
    function enter(element: Element, { block, code }: Surroundings) {
      if (element.matches(textBlock)) {
        if (block) simpleBlocks.delete(block);
        simpleBlocks.add((block = element));
      }
      const name = element.localName;
      if (name === "table") addTable(element as HTMLTableElement);
      else if (name === "pre") {
        code = readsLines(element) ? element : null;
        if (code && !codeBlocks.has(code)) freshCode.add(code);
        if (code && block) {
          simpleBlocks.delete(block);
          block = null;
        }
      } else if (name === "input" || name === "textarea") scanField(element);
      if (element.hasAttribute("data-content")) dirtyRows.add(element);
      return { block, code };
    }
    function walk(node: Node, inside: Surroundings) {
      let hasText = false;
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === Node.TEXT_NODE) hasText = true;
        else if (isElement(child)) {
          arrive(child, isNotable(child) ? enter(child, inside) : inside);
        }
      }
      if (hasText) queueText(node, inside);
    }
    function arrive(element: Element, inside: Surroundings) {
      const text = known.get(element);
      if (text) {
        text.isAlone = false;
        dirty.add(element);
        if (inside.code) freshCode.delete(inside.code);
      }
      const shadow = element.shadowRoot;
      if (shadow && element.isConnected && !observers.has(shadow)) observe(shadow);
      walk(element, inside);
    }
    if (isElement(root)) arrive(root, isNotable(root) ? enter(root, around) : around);
    else walk(root, around);
  }

  /** Forgets a part of the page that was removed. If it moved, it is also among what was added. */
  function leave(root: Node) {
    if (!root.isConnected && (isElement(root) || isShadowRootOfAnyWindow(root))) forget(root);
  }
  function forget(root: Element | ShadowRoot) {
    if (known.has(root)) drop(root);
    if (fields.size && isElement(root)) fields.delete(root);
    const shadow = isElement(root) && root.shadowRoot;
    if (shadow && observers.has(shadow)) {
      // A view can empty itself just before it is removed, and disconnecting drops those changes.
      for (const change of observers.get(shadow)!.takeRecords()) change.removedNodes.forEach(leave);
      disconnect(shadow);
      forget(shadow);
    }
    for (let child = root.firstElementChild; child; child = child.nextElementSibling) forget(child);
  }
  function input(event: Event) {
    if (isElementOfAnyWindow(event.target)) scanField(event.target);
  }

  function onChanges(changes: MutationRecord[]) {
    for (const change of changes) {
      if (change.type === "characterData") queue(change.target.parentNode);
      else if (change.type === "attributes") scanField(change.target);
      else {
        const around = queue(change.target);
        for (const node of change.removedNodes) leave(node);
        for (const node of change.addedNodes)
          visit(node, node.parentNode === change.target ? around : queue(node.parentNode));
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
    visit(container, nothing);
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
    for (const root of known.keys()) drop(root);
    markElements();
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

function selectDetector(settings: ClientSettings, machines: ReadonlyArray<string>) {
  if (!settings.broadcastMode) return null;
  const locked = broadcastPackTypes(settings.broadcastPacks);
  const types = allTypes.filter(
    (type) => locked.has(type) || settings.broadcastTypes.includes(type),
  );
  return sharedDetector(
    types,
    types.includes("host") ? [...settings.broadcastWords, ...machines] : settings.broadcastWords,
  );
}

export function useBroadcastMode(view: Window) {
  const hydrated = useClientSettingsHydrated();
  // A machine called "Work" keeps its name, or the word would disappear from every sentence.
  const machines = useEnvironmentIdentities()
    .map(({ label }) => label)
    .filter((label) => /[^\p{L}]/u.test(label.trim()));
  // Until the saved choices are known, hide every type.
  const find = useClientSettings((settings) =>
    hydrated ? selectDetector(settings, machines) : sharedDetector(allTypes, machines),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register highlights in each window before it paints
  useLayoutEffect(() => (find ? maskBroadcastText(view.document, find) : undefined), [find, view]);
  return find !== null;
}
