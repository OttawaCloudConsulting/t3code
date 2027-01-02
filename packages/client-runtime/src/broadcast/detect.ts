import type { BroadcastTypeId } from "./catalog.ts";
import { rules, type Field } from "./rules.ts";

export interface BroadcastTextContext {
  /** The label that describes the whole text, such as its table column's heading. */
  readonly label?: string;
  /** The first lines of the table or statement that the text continues, without its own line. */
  readonly above?: string;
  /** Receives each full name that a label identified, such as the one after "Patient:". */
  readonly onName?: (name: string) => void;
}

/** Returns sorted, non-overlapping `[start, end)` ranges of `text` to hide. */
export type BroadcastDetector = (
  text: string,
  context?: BroadcastTextContext,
) => ReadonlyArray<readonly [start: number, end: number]>;

type Range = [start: number, end: number];

interface Found {
  readonly ranges: Range[];
  readonly onName?: BroadcastTextContext["onName"];
}

// One capitalized word is too often an ordinary word to hide it without its label.
const fullName = /^\p{Lu}\S*(?: (?:&|\p{Lu}\S*))+$/u;

function merge(ranges: Range[]) {
  ranges.sort((a, b) => a[0] - b[0]);
  const result: Range[] = [];
  for (const range of ranges) {
    const last = result.at(-1);
    if (last && last[1] >= range[0]) last[1] = Math.max(last[1], range[1]);
    else result.push(range);
  }
  return result;
}

function wordPattern(words: readonly string[]) {
  const names = words.map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean);
  if (!names.length) return;
  const alternatives = [...new Set(names)]
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll(" ", "\\s+"));
  const letter = "[\\p{L}\\p{M}\\p{N}_]";
  return new RegExp(`(?<!${letter})(?:${alternatives.join("|")})(?!${letter})`, "giu");
}

function compileField(field: Field) {
  const key = field.label.source.replaceAll(" ", "[ ._-]?");
  const suffix = field.numbered ? "(?:[ _.-]?(?:id|no|num|number))?" : "";
  return {
    ...field,
    inline: new RegExp(`(?:${key})${suffix}(?!\\w)`, "gi"),
    header: new RegExp(`(?:^|[ _./-])(?:${key})${suffix}$`, "i"),
  };
}

type CompiledField = ReturnType<typeof compileField>;

function headerFields(fields: readonly CompiledField[], label: string) {
  if (label.length < 2 || label.length > 80 || !/[a-z]/i.test(label)) return [];
  const key = label
    .replace(/\([^)]{1,30}\)/g, "")
    .replace(/["'\x60*#[\]]/g, "")
    .trim()
    .replace(/[.:]$/, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2");
  return fields.filter((field) => field.header.test(key));
}

function addValue(
  found: Found,
  field: Field,
  raw: string,
  start: number,
  source: "bare" | "assignment" | "column",
) {
  const prefix = /^[ \t"'\x60]*(?:\*\*)?/.exec(raw)![0];
  const quoted = source === "assignment" && /["']/.test(prefix);
  const pattern = quoted && field.quoted ? field.quoted : field.value;
  const body = raw.slice(prefix.length);
  let value = pattern.exec(body)?.[0].trimEnd();
  if (!value) return;
  if (source !== "column" && !quoted && value.includes(" ")) {
    const nextLabel = body.slice(0, value.length + 2).search(/,?[ \t][\w-]{1,32}[ \t]?[:=]/);
    if (nextLabel > 0) value = value.slice(0, nextLabel).trimEnd();
  }
  if (field.valid && !field.valid(value, quoted ? "quoted" : source)) return;
  const at = start + prefix.length;
  found.ranges.push([at, at + value.length]);
  if (field.repeats && source !== "bare" && fullName.test(value)) found.onName?.(value);
}

function inlineValues(text: string, field: CompiledField, found: Found) {
  for (const match of text.matchAll(field.inline)) {
    const before = text[match.index - 1];
    if (before && /[a-z\d]/i.test(before) && !(/[a-z]/.test(before) && /[A-Z]/.test(match[0][0]!)))
      continue;
    const start = match.index + match[0].length;
    const rest = text.slice(start, start + 640);
    const separator =
      /^(?:["'\x60*]{1,3}(?=[ \t:=]))?(?:[ .]{0,3}\([^():\n]{1,30}\))?(?:[, .]{1,3}(?:(?:no|num|number|id|is|are|of)\b|n°))?[ \t.#]{0,48}(?::|=>?)?(?:\*\*)?[ \t]{0,48}(?:new Date\()?/i.exec(
        rest,
      )![0];
    if (!separator || (separator.endsWith(".") && !/^[A-Z\d]/.test(rest.slice(separator.length))))
      continue;
    addValue(
      found,
      field,
      rest.slice(separator.length),
      start + separator.length,
      /[:=#]/.test(separator) ? "assignment" : "bare",
    );
  }
}

function cells(line: string, separator: RegExp) {
  const row: Array<{ value: string; offset: number }> = [];
  let offset = 0;
  for (const match of line.matchAll(separator)) {
    if (match[0].startsWith('"')) continue;
    row.push({ value: line.slice(offset, match.index), offset });
    offset = match.index + match[0].length;
  }
  row.push({ value: line.slice(offset), offset });
  return row;
}

function tableValues(text: string, fields: readonly CompiledField[], found: Found) {
  const aligned = / {2,}/g;
  let columns: Field[][] | undefined;
  let separator = /\|/g;
  let offset = 0;
  for (const raw of text.split("\n")) {
    const line = raw.includes("\t") ? raw : raw.trim();
    const at = offset + raw.indexOf(line);
    offset += raw.length + 1;
    if (!line.trim()) {
      columns = undefined;
      continue;
    }
    if (/^[\s|:+-]+$/.test(line)) continue;
    if (columns) {
      let row = cells(line, separator);
      if (separator === aligned && row.length > columns.length && /^\d+$/.test(row[0]!.value)) {
        row = row.slice(-columns.length);
      }
      if (row.length === columns.length) {
        for (const [i, cell] of row.entries()) {
          for (const field of columns[i]!)
            addValue(found, field, cell.value, at + cell.offset, "column");
        }
        continue;
      }
      columns = undefined;
    }
    if (!/[a-z]/i.test(line) || /[=:{}<>[\]]|\/\//.test(line) || !/[\t,;|]| {2}/.test(line))
      continue;
    separator = line.includes("|")
      ? /\|/g
      : line.includes("\t")
        ? /\t/g
        : line.includes(";")
          ? /"[^"]*"|;/g
          : line.includes(",") && !/\S {3}/.test(line)
            ? /"[^"]*"|,/g
            : aligned;
    const header = cells(line, separator);
    if (
      header.filter((c) => c.value.trim()).length < 2 ||
      header.some((c) => c.value.length > 48 || /[!?+*\\]/.test(c.value))
    )
      continue;
    const keys = header.map((c) => headerFields(fields, c.value));
    if (keys.some((k) => k.length)) columns = keys;
  }
}

function insertValues(text: string, fields: readonly CompiledField[], found: Found) {
  const insert = /\binsert\s+into\s+[\w."\x60[\]]+\s*\(([\w\s,"\x60[\]]+)\)\s*values\b/gi;
  const cell = /\s*(?:\)\s*,\s*)?([,(])\s*('(?:[^']|'')*'|"[^"]*"|[^'"(),\s][^,()]*)/gy;
  for (const match of text.matchAll(insert)) {
    const columns = match[1]!.split(",").map((k) => headerFields(fields, k));
    cell.lastIndex = match.index + match[0].length;
    let i = 0;
    for (let m = cell.exec(text); m; m = cell.exec(text)) {
      if (m[1] === "(") i = 0;
      const value = m[2]!;
      for (const field of columns[i++] ?? [])
        addValue(found, field, value, cell.lastIndex - value.length, "column");
    }
  }
}

/** `words` are the user's own client and project names. They are always hidden. */
export function createBroadcastDetector(
  types: ReadonlySet<BroadcastTypeId>,
  words: ReadonlyArray<string>,
): BroadcastDetector {
  const active = [...types].map((type) => rules[type]);
  const fields = active.flatMap((rule) => rule.fields ?? []).map(compileField);
  const patterns = active.flatMap((rule) =>
    (rule.patterns ?? []).map((pattern) => ({ pattern, valid: rule.valid })),
  );
  const names = wordPattern(words);
  if (names) patterns.push({ pattern: names, valid: undefined });
  // One alternation, in this order, hides everything Broadcast mode hid before it had packs.
  const basic = Object.values(rules).filter((rule) => rule.basic && active.includes(rule));
  function combined(rulesToJoin: typeof basic) {
    if (!rulesToJoin.length) return;
    return new RegExp(rulesToJoin.map((rule) => rule.basic!.source).join("|"), "gi");
  }
  const withEmail = combined(basic);
  const withoutEmail = combined(basic.filter((rule) => rule !== rules.email));
  return (text, context) => {
    const ranges: Range[] = [];
    const legacy = text.includes("@") ? withEmail : withoutEmail;
    if (legacy) {
      // A match that spans lines must not use up the start of a match on the next line.
      const lines = text.includes("\n") ? [text, ...text.split("\n")] : [text];
      let offset = 0;
      for (const [i, line] of lines.entries()) {
        for (const match of line.matchAll(legacy))
          ranges.push([offset + match.index, offset + match.index + match[0].length]);
        if (i > 0) offset += line.length + 1;
      }
    }
    for (const { pattern, valid } of patterns) {
      for (const match of text.matchAll(pattern)) {
        if (!valid || valid(match[0])) ranges.push([match.index, match.index + match[0].length]);
      }
    }
    if (fields.length) {
      const found: Found = { ranges, ...(context?.onName && { onName: context.onName }) };
      if (context?.label) {
        for (const field of headerFields(fields, context.label))
          addValue(found, field, text, 0, "column");
      }
      for (const field of fields) inlineValues(text, field, found);
      if (text.includes("\n")) tableValues(text, fields, found);
      if (/\binsert\b/i.test(text)) insertValues(text, fields, found);
      if (context?.above) {
        const lead = context.above + "\n";
        const joined: Found = { ...found, ranges: [] };
        tableValues(lead + text, fields, joined);
        if (/\binsert\b/i.test(lead)) insertValues(lead + text, fields, joined);
        for (const [start, end] of joined.ranges)
          if (start >= lead.length) ranges.push([start - lead.length, end - lead.length]);
      }
    }
    return merge(ranges);
  };
}

const maxNames = 200;

/** Hides a full name everywhere once a label has identified it, like `Patient: Ann Lee`. */
export function createNameMemory(detect: BroadcastDetector) {
  const names = new Set<string>();
  let repeated: BroadcastDetector | undefined;
  return {
    /** Like the detector. `previous` has the names this text held before it changed. */
    find(text: string, context?: BroadcastTextContext, previous?: ReadonlySet<string>) {
      const current = new Set<string>();
      const ranges = detect(text, { ...context, onName: (name) => current.add(name) });
      const added = [...current].filter((name) => !names.has(name));
      if (added.length) {
        // A name that is still being written, such as "Ann Le", gives way to the longer one.
        for (const old of previous ?? [])
          if (!current.has(old) && added.some((name) => name.startsWith(old))) names.delete(old);
        for (const name of added) names.add(name);
        for (const oldest of names) {
          if (names.size <= maxNames) break;
          names.delete(oldest);
        }
        repeated = createBroadcastDetector(new Set(), [...names]);
      }
      const again = repeated?.(text) ?? [];
      return {
        ranges: again.length
          ? merge([...ranges, ...again].map(([start, end]): Range => [start, end]))
          : ranges,
        names: current,
        added,
      };
    },
  };
}
