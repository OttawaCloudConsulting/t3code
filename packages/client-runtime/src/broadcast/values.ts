import { wideCode } from "./codes.ts";
import type { Field } from "./rules.ts";

export type Range = [start: number, end: number];

export interface Found {
  readonly ranges: Range[];
  readonly onName: ((name: string) => void) | undefined;
}

/** A field whose expressions match only at their `lastIndex`. */
export interface CompiledField {
  /** Its place in the list of where each field and pattern last ended. */
  readonly index: number;
  readonly numbered: boolean;
  readonly labelled: boolean;
  readonly repeats: boolean;
  readonly value: RegExp;
  readonly quoted: RegExp | undefined;
  readonly valid: Field["valid"];
}

const sticky = ({ source, flags }: RegExp) => new RegExp(source.replace(/^\^/, ""), flags + "y");

export function compileField(field: Field, index: number): CompiledField {
  return {
    index,
    numbered: field.numbered ?? false,
    labelled: field.labelled ?? false,
    repeats: field.repeats ?? false,
    value: sticky(field.value),
    quoted: field.quoted && sticky(field.quoted),
    valid: field.valid,
  };
}

// One capitalized word is too often an ordinary word to hide it without its label.
const fullName = /^\p{Lu}\S*(?: (?:&|\p{Lu}\S*))+$/u;
const nextLabel = /,?[ \t][\w-]{1,32}[ \t]?[:=]/;
// No value expression reads further than this.
const maxValueLength = 520;

const isBlank = (code: number) => code === 32 || code === 9;
const isQuote = (code: number) => code === 34 || code === 39 || code === 96;

/**
 * Adds the value of `field` at `at` in `text`, which is at `offset` in the whole text. The value
 * is read as if the text stopped at `limit`.
 */
function addValue(
  found: Found,
  field: CompiledField,
  text: string,
  at: number,
  limit: number,
  offset: number,
  source: "bare" | "assignment" | "column",
) {
  let start = at;
  let quoted = false;
  for (; start < limit; start++) {
    const code = text.charCodeAt(start);
    if (isQuote(code)) quoted ||= source === "assignment" && code !== 96;
    else if (!isBlank(code)) break;
  }
  if (text.charCodeAt(start) === 42 && start + 1 < limit && text.charCodeAt(start + 1) === 42)
    start += 2;
  if (limit < text.length && limit - start < maxValueLength) {
    text = text.slice(start, limit);
    offset += start;
    start = 0;
  }
  const pattern = quoted && field.quoted ? field.quoted : field.value;
  pattern.lastIndex = start;
  if (!pattern.test(text)) return;
  let value = text.slice(start, pattern.lastIndex).trimEnd();
  if (!value) return;
  if (source !== "column" && !quoted && value.includes(" ")) {
    const line = text.slice(start, start + value.length + 2);
    const next = line.includes(":") || line.includes("=") ? line.search(nextLabel) : -1;
    if (next > 0) value = value.slice(0, next).trimEnd();
  }
  if (field.valid && !field.valid(value, quoted ? "quoted" : source)) return;
  found.ranges.push([offset + start, offset + start + value.length]);
  if (field.repeats && source !== "bare" && found.onName && fullName.test(value))
    found.onName(value);
}

/** Adds the value of `field` that `text` holds, which is a table cell at `offset`. */
export function addCell(found: Found, field: CompiledField, text: string, offset: number) {
  addValue(found, field, text, 0, text.length, offset, "column");
}

const separatorPattern =
  /^(?:["'\x60*]{1,3}(?=[ \t:=]))?(?:[ .]{0,3}\([^():\n]{1,30}\))?(?:[, .]{1,3}(?:(?:no|num|number|id|is|are|of)\b|n°))?[ \t.#]{0,48}(?::|=>?)?(?:\*\*)?[ \t]{0,48}(?:new Date\()?/i;
const maxLabelledLength = 640;

// Characters that can follow a label. Any other ends the search there.
const canSeparate = new Uint8Array(256);
for (const char of " \t\"'\x60#(*,.:=") canSeparate[char.charCodeAt(0)] = 1;
/** Whether "no", "num", "number", "id", "is", "are", "of" or "n°" may start at `at`. */
function startsWord(codes: Uint8Array, at: number) {
  const second = codes[at + 1]! | 32;
  switch (codes[at]! | 32) {
    case 110:
      return second === 111 || second === 117 || second >= wideCode;
    case 105:
      return second === 100 || second === 115;
    case 97:
      return second === 114;
    case 111:
      return second === 102;
    default:
      return false;
  }
}

/** Adds the value after a label that ends at `end`. `codes` has the codes of `text`. */
export function addLabelledValue(
  found: Found,
  field: CompiledField,
  text: string,
  codes: Uint8Array,
  end: number,
) {
  let code = codes[end]!;
  if (!canSeparate[code]) return;
  let at = end;
  let assigned = false;
  // By hand, this reads what `separatorPattern` reads, unless a word or a parenthesis is in it.
  let simple = true;
  if (isQuote(code) || code === 42) {
    let after = end + 1;
    while (isQuote(codes[after]!) || codes[after] === 42) after++;
    const next = codes[after]!;
    if (after - end <= 3 && (isBlank(next) || next === 58 || next === 61)) at = after;
  }
  if (codes[at] === 32 || codes[at] === 46 || codes[at] === 44 || codes[at] === 40) {
    let after = at;
    while (after < at + 3 && (codes[after] === 32 || codes[after] === 46 || codes[after] === 44))
      after++;
    simple = codes[after] !== 40 && !startsWord(codes, after);
  }
  if (simple) {
    for (const last = at + 48; at < last; at++) {
      code = codes[at]!;
      if (code === 35) assigned = true;
      else if (!isBlank(code) && code !== 46) break;
    }
    if (codes[at] === 58 || codes[at] === 61) {
      assigned = true;
      at += codes[at] === 61 && codes[at + 1] === 62 ? 2 : 1;
    }
    if (codes[at] === 42 && codes[at + 1] === 42) at += 2;
    for (const last = at + 48; at < last && isBlank(codes[at]!); at++);
    // "new Date("
    simple = (codes[at]! | 32) !== 110 || (codes[at + 1]! | 32) !== 101;
  }
  if (!simple) {
    const separator = separatorPattern.exec(text.slice(end, end + maxLabelledLength))![0];
    at = end + separator.length;
    assigned = /[:=#]/.test(separator);
  }
  if (at === end || (!assigned && field.labelled)) return;
  if (codes[at - 1] === 46 && !/[A-Z\d]/.test(text[at] ?? "")) return;
  const limit = Math.min(text.length, end + maxLabelledLength);
  addValue(found, field, text, at, limit, 0, assigned ? "assignment" : "bare");
}

/** Returns the fields that a column with this heading holds. */
export type ReadHeading = (heading: string) => ReadonlyArray<CompiledField>;

export interface Table {
  readonly separator: "|" | "\t" | ";" | "," | "  ";
  readonly columns: ReadonlyArray<ReadonlyArray<CompiledField>>;
}

/** The start and the end of each cell in a line. */
function splitCells(line: string, separator: Table["separator"]) {
  const bounds = [0];
  const quotes = separator === ";" || separator === ",";
  let from = 0;
  for (let next = line.indexOf(separator); next >= 0; next = line.indexOf(separator, from)) {
    const open = quotes ? line.indexOf('"', from) : -1;
    if (open >= 0 && open < next) {
      const close = line.indexOf('"', open + 1);
      from = (close < 0 ? open : close) + 1;
      continue;
    }
    from = next + separator.length;
    if (separator === "  ") while (line.charCodeAt(from) === 32) from++;
    bounds.push(next, from);
  }
  bounds.push(line.length);
  return bounds;
}

// A table without tabs can be indented, so the space around its lines does not count.
const tableLine = (raw: string) => (raw.includes("\t") ? raw : raw.trim());

function readTable(raw: string, readHeading: ReadHeading): Table | undefined {
  const line = tableLine(raw);
  if (/[=:{}<>[\]]|\/\//.test(line) || !/[a-z]/i.test(line) || !/[\t,;|]| {2}/.test(line)) return;
  const separator = line.includes("|")
    ? "|"
    : line.includes("\t")
      ? "\t"
      : line.includes(";")
        ? ";"
        : line.includes(",") && !/\S {3}/.test(line)
          ? ","
          : "  ";
  const bounds = splitCells(line, separator);
  const cells: string[] = [];
  let filled = 0;
  for (let i = 0; i < bounds.length; i += 2) {
    const cell = line.slice(bounds[i], bounds[i + 1]);
    if (cell.length > 48 || /[!?+*\\]/.test(cell)) return;
    if (cell.trim()) filled++;
    cells.push(cell);
  }
  if (filled < 2) return;
  const columns = cells.map(readHeading);
  return columns.some((fields) => fields.length) ? { separator, columns } : undefined;
}

/**
 * Reads the lines of `text` from `start` as rows of `table`, up to one that is not a row. Returns
 * where that line starts, and the table if the text ended first.
 */
function readRows(text: string, start: number, table: Table, found: Found) {
  const { separator, columns } = table;
  let offset = start;
  while (offset <= text.length) {
    const newline = text.indexOf("\n", offset);
    const end = newline < 0 ? text.length : newline;
    const raw = text.slice(offset, end);
    const line = tableLine(raw);
    if (!line.trim()) return { next: end + 1 };
    if (!/^[\s|:+-]+$/.test(line)) {
      const bounds = splitCells(line, separator);
      let first = 0;
      if (separator === "  " && bounds.length > columns.length * 2) {
        // Each row of a data frame has its number before the cells.
        if (/^\d+$/.test(line.slice(0, bounds[1]))) first = bounds.length - columns.length * 2;
      }
      if (bounds.length - first !== columns.length * 2) return { next: offset };
      const at = offset + raw.indexOf(line);
      for (const [i, fields] of columns.entries()) {
        if (!fields.length) continue;
        const cell = bounds[first + i * 2]!;
        const value = line.slice(cell, bounds[first + i * 2 + 1]);
        for (const field of fields) addCell(found, field, value, at + cell);
      }
    }
    offset = end + 1;
  }
  return { next: offset, table };
}

/** Adds the values in tables. `headings` has the starts of the lines that may be a heading. */
export function addTableValues(
  text: string,
  headings: readonly number[],
  above: Table | undefined,
  readHeading: ReadHeading,
  found: Found,
) {
  let next = above ? readRows(text, 0, above, found).next : 0;
  for (const start of headings) {
    if (start < next) continue;
    const end = text.indexOf("\n", start);
    const table = readTable(text.slice(start, end), readHeading);
    if (table) next = readRows(text, end + 1, table, found).next;
  }
}

/** The table that is still open after all lines of `text`, and the names in it. */
export function readTableAbove(text: string, readHeading: ReadHeading) {
  const names: string[] = [];
  const found: Found = { ranges: [], onName: (name) => names.push(name) };
  let table: Table | undefined;
  let next = 0;
  let start = 0;
  for (const line of text.split("\n")) {
    const end = start + line.length;
    if (start >= next) {
      table = readTable(line, readHeading);
      if (table) ({ next, table } = readRows(text, end + 1, table, found));
    }
    start = end + 1;
  }
  return { table, names };
}

export function addInsertValues(text: string, readHeading: ReadHeading, found: Found) {
  const insert = /\binsert\s+into\s+[\w."\x60[\]]+\s*\(([\w\s,"\x60[\]]+)\)\s*values\b/gi;
  const cell = /\s*(?:\)\s*,\s*)?([,(])\s*('(?:[^']|'')*'|"[^"]*"|[^'"(),\s][^,()]*)/gy;
  for (const match of text.matchAll(insert)) {
    const columns = match[1]!.split(",").map(readHeading);
    cell.lastIndex = match.index + match[0].length;
    let i = 0;
    for (let m = cell.exec(text); m; m = cell.exec(text)) {
      if (m[1] === "(") i = 0;
      const value = m[2]!;
      for (const field of columns[i++] ?? [])
        addCell(found, field, value, cell.lastIndex - value.length);
    }
  }
}
