import type { BroadcastTypeId } from "./catalog.ts";
import {
  currencyCode,
  digit,
  domainStart,
  emailStart,
  foldedLetterCode,
  ipv6Start,
  isDigit,
  isWord,
  kinds,
  lineEndCode,
  numberStart,
  readCodes,
  schemeStart,
  secretStart,
  upper,
  wideCode,
} from "./codes.ts";
import { codesLike, expandLabel, WordTrie } from "./labels.ts";
import { foldCase, isAscii, NameFinder } from "./names.ts";
import { partEnd } from "./parts.ts";
import {
  afterDigitHere,
  assignmentHere,
  capitalCodes,
  digitCodes,
  hexCodes,
  hexHere,
  innerWordHere,
  letterCodes,
  placeBits,
  PlaceFilter,
  symbolHere,
  wordCodes,
  wordHere,
} from "./places.ts";
import { rules, type Pattern, type Start } from "./rules.ts";
import {
  addCell,
  addInsertValues,
  addLabelledValue,
  addTableValues,
  compileField,
  readTableAbove,
  type CompiledField,
  type Found,
  type Range,
  type Table,
} from "./values.ts";

export interface BroadcastTextContext {
  /** The label that describes the whole text, such as its table column's heading. */
  readonly label?: string | undefined;
  /** The first lines of the table or statement that the text continues, without its own line. */
  readonly above?: string | undefined;
  /** Names to hide besides the detector's own. */
  readonly names?: NameFinder | undefined;
  /** Receives each full name that a label identified, such as the one after "Patient:". */
  readonly onName?: ((name: string) => void) | undefined;
}

export type BroadcastRanges = ReadonlyArray<readonly [start: number, end: number]>;

export interface BroadcastDetector {
  /** Returns sorted, non-overlapping `[start, end)` ranges of `text` to hide. */
  (text: string, context?: BroadcastTextContext): BroadcastRanges;
  /** Whether one of the detector's own names can start in `text` and go on after it. */
  readonly nameMayContinue?: (text: string) => boolean;
}

const code = (char: string) => char.charCodeAt(0);

function merge(ranges: Range[]) {
  if (ranges.length < 2) return ranges;
  ranges.sort((a, b) => a[0] - b[0]);
  const result: Range[] = [];
  for (const range of ranges) {
    const last = result.at(-1);
    if (last && last[1] >= range[0]) last[1] = Math.max(last[1], range[1]);
    else result.push(range);
  }
  return result;
}

// The characters that can be between two groups of digits or after them, each as one bit.
const numberMarks = new Uint8Array(256);
for (const [i, char] of Array.from(" .-(/").entries()) numberMarks[code(char)] = 1 << i;
const marksIn = (chars: string) => {
  let marks = 0;
  for (const char of chars) marks |= numberMarks[code(char)]!;
  return marks;
};

/** A pattern that starts with groups of digits, in the form that is fastest to compare. */
interface NumberStart {
  readonly pattern: CompiledPattern;
  /** How many groups it has. 0 if it is any long number. */
  readonly groups: number;
  /** The shortest and the longest length of each group, one after the other. */
  readonly lengths: readonly number[];
  readonly between: number;
  /** What must follow. 0 for anything. */
  readonly next: number;
  readonly capital: boolean;
  readonly longNumber: number;
}

interface CompiledPattern {
  /** Its place in the list of where each field and pattern last ended. */
  readonly index: number;
  /** Matches only at its `lastIndex`. */
  readonly find: RegExp;
  readonly valid: ((value: string) => boolean) | undefined;
  /** Its place among the patterns that compete for the same text, or -1. */
  readonly rival: number;
}

/** What a word in the text can be the start of. All entries have one shape, which is faster. */
interface Entry {
  readonly kind: "label" | "word" | "unit" | "domain" | "insert";
  readonly field: CompiledField | undefined;
  /** A field's label is the first of its words that fits, not the longest. */
  readonly rank: number;
  readonly pattern: CompiledPattern | undefined;
  readonly word: string;
  readonly back: number;
  readonly symbols: boolean;
}
const entry = (kind: Entry["kind"], props: Partial<Entry>): Entry => ({
  kind,
  field: undefined,
  rank: 0,
  pattern: undefined,
  word: "",
  back: 0,
  symbols: false,
  ...props,
});

/** A rival pattern can start at `from`, and holds the character after `to`. */
interface Claim {
  readonly pattern: CompiledPattern;
  readonly from: number;
  readonly to: number;
}

/** Where a label that stops at `end` ends with its "no." or "id". -1 if it is part of a longer word. */
function labelEnd(field: CompiledField, codes: Uint8Array, end: number) {
  if (field.numbered) {
    const code = codes[end]!;
    const at = code === 32 || code === 45 || code === 46 || code === 95 ? end + 1 : end;
    const first = codes[at]! | 32;
    let length = 0;
    if (first === 105) {
      if ((codes[at + 1]! | 32) === 100) length = 2; // id
    } else if (first === 110) {
      const second = codes[at + 1]! | 32;
      if (second === 111) length = 2; // no
      else if (second === 117 && (codes[at + 2]! | 32) === 109) {
        length = 3; // num
        const ending = [98, 101, 114]; // ber
        if (ending.every((letter, i) => (codes[at + 3 + i]! | 32) === letter)) length = 6;
      }
    }
    if (length && !isWord(codes[at + length]!)) return at + length;
  }
  return isWord(codes[end]!) ? -1 : end;
}

const noRanges: Range[] = [];
const maxHeadings = 200;

// What can follow a table heading's cell, and what a cell can have around its label.
const endsCell = new Uint8Array(256).fill(1, wideCode);
for (const char of "\0\t\n\v\f\r,;|.()") endsCell[code(char)] = 1;
const quotesCell = new Uint8Array(256);
for (const char of "\"'\x60*#") quotesCell[code(char)] = 1;

/** Whether the label that stops at `end` can be the end of a table heading's cell. */
function mayEndCell(codes: Uint8Array, end: number) {
  let at = end;
  while (codes[at] === 32 || quotesCell[codes[at]!]) at++;
  return endsCell[codes[at]!] === 1 || (codes[end] === 32 && codes[end + 1] === 32);
}

/**
 * Finds the places in a text where a pattern or a label can start, and tries it only there. It
 * reads the text once, however many types are on.
 *
 * `words` are the user's own client and project names. They are always hidden.
 */
export function createBroadcastDetector(
  types: ReadonlySet<BroadcastTypeId>,
  words: ReadonlyArray<string>,
): BroadcastDetector {
  const active = [...types].map((type) => rules[type]);
  const filter = new PlaceFilter();
  const trie = new WordTrie<Entry>();
  const numberStarts: NumberStart[] = [];
  const byPair = { A9: [] as CompiledPattern[], AA: [] as CompiledPattern[] };
  const bySymbol = {
    "+": [] as CompiledPattern[],
    "(": [] as CompiledPattern[],
    "-": [] as CompiledPattern[],
  };
  const byPlace: Record<NonNullable<Start["special"]>, CompiledPattern[]> = {
    assignment: [],
    azure: [],
    domain: [],
    email: [],
    hex: [],
    ipv6: [],
    line: [],
    login: [],
    price: [],
    vehicle: [],
  };
  const symbolUnits: Entry[] = [];
  let count = 0;

  const knownStarts = new Set<string>();
  function addWord(here: number, word: string, found: Entry) {
    trie.add(word, found);
    const start = here + word.slice(0, 2);
    if (knownStarts.has(start)) return;
    knownStarts.add(start);
    filter.add(here, codesLike(word[0]!), codesLike(word[1]!));
  }

  function addSpecialStart(pattern: CompiledPattern, special: NonNullable<Start["special"]>) {
    byPlace[special].push(pattern);
    switch (special) {
      case "assignment":
        return filter.add(assignmentHere, [code(":"), code("=")]);
      case "domain":
        for (const label of ["int", "hq", "corp", "internal", "lan", "intranet", "local"])
          addWord(wordHere, label, entry("domain", { pattern }));
        return;
      case "email":
        return filter.add(symbolHere, [code("@")], [...wordCodes, code("."), code("-")]);
      case "hex":
        return filter.add(hexHere, [code(":"), code("-"), code(".")], hexCodes);
      case "ipv6":
        return filter.add(symbolHere, [code(":")], [...hexCodes, code(":")]);
      case "line":
        return filter.add(symbolHere, [code("\n"), code("\r"), lineEndCode]);
      case "login":
        return filter.add(symbolHere, [code(":")], [code("/")]);
      case "price":
        return filter.add(symbolHere, [code("$"), currencyCode]);
      case "vehicle": {
        const codes = [...capitalCodes, ...digitCodes];
        return filter.add(wordHere, codes, codes);
      }
    }
  }

  function addPattern({ find, starts }: Pattern, valid: CompiledPattern["valid"], rival = -1) {
    const expression = new RegExp(find.source, find.flags.replace("g", "y"));
    const pattern = { index: count++, find: expression, valid, rival };
    for (const start of starts) {
      for (const word of start.words ?? [])
        addWord(wordHere, word, entry("word", { pattern, word, back: start.back ?? 0 }));
      for (const word of start.unit?.words ?? []) {
        const unit = entry("unit", { pattern, word, symbols: !!start.unit?.symbols });
        addWord(wordHere | afterDigitHere, word, unit);
      }
      if (start.unit?.symbols) symbolUnits.push(entry("unit", { pattern, symbols: true }));
      if (start.digits || start.longNumber) {
        const { digits = [], between = "", next = "", longNumber = 0 } = start;
        const lengths = digits.flatMap((length) =>
          typeof length === "number" ? [length, length] : [...length],
        );
        numberStarts.push({
          pattern,
          groups: digits.length,
          lengths,
          between: marksIn(between),
          next: marksIn(next.replace("A", " ")),
          capital: next === "A",
          longNumber,
        });
        if (longNumber || lengths[1]! > 1) filter.add(wordHere, digitCodes, digitCodes);
        if (longNumber || lengths[0] === 1)
          filter.add(
            wordHere,
            digitCodes,
            Array.from(longNumber ? " -" : between + next.replace("A", " "), code),
          );
      }
      if (start.pair) {
        byPair[start.pair].push(pattern);
        if (start.pair === "AA") filter.add(wordHere, capitalCodes, capitalCodes);
        else filter.add(wordHere, letterCodes, digitCodes);
      }
      for (const symbol of start.symbols ?? "") {
        bySymbol[symbol as keyof typeof bySymbol].push(pattern);
        // A minus is found with the number after it.
        if (symbol !== "-") filter.add(symbolHere, [code(symbol)], [...digitCodes, code("(")]);
      }
      if (start.special) addSpecialStart(pattern, start.special);
    }
    return pattern;
  }

  // These hide everything Broadcast mode hid before it had packs. They compete in this order.
  const rivals: CompiledPattern[] = [];
  for (const rule of Object.values(rules))
    if (rule.basic && active.includes(rule))
      rivals.push(addPattern(rule.basic, undefined, rivals.length));
  for (const rule of active) {
    for (const pattern of rule.patterns ?? []) addPattern(pattern, rule.valid);
    for (const source of rule.fields ?? []) {
      const field = compileField(source, count++);
      for (const [rank, label] of expandLabel(source.label.source).entries())
        addWord(wordHere | innerWordHere, label, entry("label", { field, rank }));
    }
  }
  const hasFields = active.some((rule) => rule.fields);
  if (hasFields) {
    addWord(wordHere, "insert", entry("insert", {}));
    filter.add(symbolHere, [code("\n")]);
  }
  const ownNames = new NameFinder(words);
  ownNames.addStarts(filter);

  const ends = new Int32Array(count);
  // What the functions below share while they read one text.
  let text = "";
  let codes: Uint8Array = new Uint8Array(1);
  let found: Found = { ranges: noRanges, onName: undefined };
  let nameRanges: Range[] = [];
  let claims: Claim[] = [];
  let insertSeen = false;
  let headingSeen = false;
  const hitFields: CompiledField[] = [];
  const hitRanks: number[] = [];
  const hitEnds: number[] = [];
  let hits = 0;

  /** Tries a pattern at `at`, unless that is inside its last match. */
  function tryAt({ find, index, valid }: CompiledPattern, at: number) {
    if (at < ends[index]!) return;
    find.lastIndex = at;
    if (!find.test(text)) return;
    const end = find.lastIndex;
    ends[index] = end;
    if (!valid || valid(text.slice(at, end))) found.ranges.push([at, end]);
  }

  /** Tries a pattern from `from`, or from the end of its last match if that is later. */
  function tryFrom(pattern: CompiledPattern, from: number, to: number) {
    if (from < 0) return;
    const last = ends[pattern.index]!;
    if (pattern.rival >= 0) claims.push({ pattern, from, to });
    else if (from >= last) tryAt(pattern, from);
    else for (let at = last; at <= to && ends[pattern.index] === last; at++) tryAt(pattern, at);
  }

  function tryUnit({ pattern, symbols }: Entry, at: number) {
    tryFrom(pattern!, numberStart(codes, at, symbols ? 33 : 26, symbols), at - 1);
  }

  function isHere({ pattern, word }: Entry, at: number) {
    if (!pattern!.find.ignoreCase) return text.startsWith(word, at);
    return text.slice(at, at + word.length).toLowerCase() === word.toLowerCase();
  }

  function onLabel(field: CompiledField, rank: number, stop: number) {
    const end = labelEnd(field, codes, stop);
    if (end < 0) return;
    headingSeen ||= mayEndCell(codes, end);
    let hit = 0;
    while (hit < hits && hitFields[hit] !== field) hit++;
    if (hit === hits) hits++;
    else if (rank > hitRanks[hit]!) return;
    hitFields[hit] = field;
    hitRanks[hit] = rank;
    hitEnds[hit] = end;
  }

  function onWord(entries: readonly Entry[], start: number, end: number) {
    for (const found of entries) {
      if (found.kind === "label") onLabel(found.field!, found.rank, end);
      else if (found.kind === "word") {
        if (isHere(found, start)) tryFrom(found.pattern!, start - found.back, start);
      } else if (found.kind === "unit") {
        if (isHere(found, start)) tryUnit(found, start);
      } else if (found.kind === "domain") {
        if (start > 0 && codes[start - 1] === 46) tryAt(found.pattern!, domainStart(codes, start));
      } else insertSeen ||= !isWord(codes[end]!);
    }
  }
  function onInnerWord(entries: readonly Entry[], _start: number, end: number) {
    for (const found of entries) if (found.kind === "label") onLabel(found.field!, found.rank, end);
  }
  function onUnit(entries: readonly Entry[], start: number) {
    for (const found of entries)
      if (found.kind === "unit" && isHere(found, start)) tryUnit(found, start);
  }

  function addHits(start: number) {
    for (let hit = 0; hit < hits; hit++) {
      const field = hitFields[hit]!;
      if (start < ends[field.index]!) continue;
      ends[field.index] = hitEnds[hit]!;
      addLabelledValue(found, field, text, codes, hitEnds[hit]!);
    }
    hits = 0;
  }

  const groupEnds = [0, 0, 0, 0];
  function onNumber(start: number) {
    if (start > 0 && codes[start - 1] === 45)
      for (const pattern of bySymbol["-"]) tryAt(pattern, start - 1);
    // Four groups of digits tell most numbers apart.
    let groups = 0;
    let end = start;
    while (groups < 4) {
      let next = groups ? end + 1 : start;
      if (!isDigit(codes[next]!)) break;
      while (isDigit(codes[next]!)) next++;
      groupEnds[groups++] = end = next;
    }
    for (const found of numberStarts) {
      if (!found.groups) {
        // With fewer than four groups, these are all of its digits.
        const digits = end - start - groups + 1;
        if ((groups === 4 || digits >= found.longNumber) && isLongNumber(start, found.longNumber))
          tryFrom(found.pattern, start, start);
      } else if (found.groups <= groups && fits(found, start)) tryFrom(found.pattern, start, start);
    }
  }
  function fits({ groups, lengths, between, next, capital }: NumberStart, start: number) {
    let from = start;
    for (let i = 0; i < groups; i++) {
      if (i > 0 && !(numberMarks[codes[from - 1]!]! & between)) return false;
      const length = groupEnds[i]! - from;
      if (length < lengths[i * 2]! || length > lengths[i * 2 + 1]!) return false;
      from = groupEnds[i]! + 1;
    }
    if (next && !(numberMarks[codes[from - 1]!]! & next)) return false;
    return !capital || kinds[codes[from]!] === upper || codes[from]! >= wideCode;
  }
  function isLongNumber(start: number, length: number) {
    let at = start;
    for (let digits = 0; digits < length; digits++) {
      if (digits && (codes[at] === 32 || codes[at] === 45)) at++;
      if (!isDigit(codes[at]!)) return false;
      at++;
    }
    return true;
  }

  function onPrice(at: number) {
    // "US" or "CA" can come before the symbol.
    const country = at > 1 ? (codes[at - 2]! | 32) * 256 + (codes[at - 1]! | 32) : 0;
    const first = country === 0x7573 || country === 0x6361 ? at - 2 : at;
    for (let start = first; start <= at; start += 2) {
      for (const unit of symbolUnits) tryUnit(unit, start);
      for (const pattern of byPlace.price) tryFrom(pattern, start, start);
    }
  }

  function onSymbol(symbol: number, at: number) {
    if (symbol === 58) {
      for (const pattern of byPlace.ipv6) tryFrom(pattern, ipv6Start(codes, at), at);
      if (codes[at + 1] === 47 && codes[at + 2] === 47)
        for (const pattern of byPlace.login) tryFrom(pattern, schemeStart(codes, at), at - 2);
    } else if (symbol === 64) {
      for (const pattern of byPlace.email) tryFrom(pattern, emailStart(codes, at), at - 1);
    } else if (symbol === 43) {
      for (const pattern of bySymbol["+"]) tryAt(pattern, at);
    } else if (symbol === 40) {
      for (const pattern of bySymbol["("]) tryAt(pattern, at);
    } else if (symbol === 36 || symbol === currencyCode) onPrice(at);
  }

  /** Two or four hexadecimal digits before `at` can be the first of a device's address. */
  function onHex(at: number) {
    const size = codes[at] === 46 ? 4 : 2;
    const start = at - size;
    if (start < 0 || !isWord(codes[start]!) || (start > 0 && isWord(codes[start - 1]!))) return;
    const next = codes[at + size + 1]!;
    if (size === 4 ? next !== 46 : next !== 45 && next !== 58) return;
    for (const pattern of byPlace.hex) tryAt(pattern, start);
  }

  function onWordStart(start: number, learned: NameFinder | undefined) {
    if (trie.canStart(codes, start)) {
      trie.walk(codes, start, onWord);
      if (hits) addHits(start);
    }
    ownNames.atWord(text, codes, start, nameRanges);
    learned?.atWord(text, codes, start, nameRanges);
    const first = kinds[codes[start]!]!;
    const second = kinds[codes[start + 1]!]!;
    if (first === digit) onNumber(start);
    else if (second === digit) {
      for (const pattern of byPair.A9) tryAt(pattern, start);
    } else if (first === upper && second === upper) {
      const third = codes[start + 2]!;
      if (isDigit(third) || (third === 32 && isDigit(codes[start + 3]!)))
        for (const pattern of byPair.AA) tryAt(pattern, start);
    }
    if (byPlace.vehicle.length && (first === digit || first === upper)) {
      let end = start + 2;
      while (end < start + 18 && isWord(codes[end]!)) end++;
      if (end === start + 17) for (const pattern of byPlace.vehicle) tryAt(pattern, start);
    }
  }

  function endLine(start: number, end: number) {
    let at = start;
    while (codes[at] === 32 || codes[at] === 9) at++;
    if (end - at < 60) return;
    // The pattern needs 60 letters, digits, "+" and "/" in a row, which other lines do not have.
    const last = at + 60;
    while (at < last && (codes[at] === 43 || codes[at] === 47 || isWord(codes[at]!))) at++;
    if (at === last) for (const pattern of byPlace.line) tryAt(pattern, start);
  }

  /** Reads the text. Returns the starts of the lines that may be a table's heading. */
  function scan(length: number, learned: NameFinder | undefined) {
    const headings: number[] = [];
    const places = filter.find(codes, length);
    // A row ends at a newline. A line, as `^` and `$` see it, also ends at a carriage return.
    let rowStart = 0;
    let lineStart = 0;
    let folded = false;
    headingSeen = false;
    for (let i = 0; places[i] !== length; i++) {
      const at = places[i]! & ((1 << placeBits) - 1);
      const here = places[i]! >>> placeBits;
      if (here === wordHere) onWordStart(at, learned);
      else if (here === innerWordHere) {
        if (!trie.canStart(codes, at)) continue;
        trie.walk(codes, at, onInnerWord);
        if (hits) addHits(at);
      } else if (here === afterDigitHere) trie.walk(codes, at, onUnit);
      else {
        const symbol = codes[at]!;
        if (here & assignmentHere)
          for (const pattern of byPlace.assignment)
            tryFrom(pattern, secretStart(codes, at), at - 1);
        if (here & hexHere) onHex(at);
        if (here & symbolHere) {
          if (symbol === 10 || symbol === 13 || symbol === lineEndCode) {
            endLine(lineStart, at);
            lineStart = at + 1;
            if (symbol === 10) {
              if (headingSeen) headings.push(rowStart);
              headingSeen = false;
              rowStart = at + 1;
            }
          } else if (symbol === foldedLetterCode) folded = true;
          else onSymbol(symbol, at);
          ownNames.atSymbol(text, codes, at, nameRanges);
          learned?.atSymbol(text, codes, at, nameRanges);
        }
      }
    }
    endLine(lineStart, length);
    for (const pattern of byPlace.azure)
      for (let at = text.indexOf("AZDO"); at >= 0; at = text.indexOf("AZDO", at + 1))
        if (at >= 75) tryAt(pattern, at - 75);
    if (folded) nameRanges = [...ownNames.findFolded(text), ...(learned?.findFolded(text) ?? [])];
    return headings;
  }

  /** Tries the rivals in `input`, which is at `offset` in the text, from the claim `index` on. */
  function tryClaims(input: string, offset: number, index: number) {
    const spans: Range[] = [];
    let last = 0;
    function tryRival({ find }: CompiledPattern, at: number) {
      find.lastIndex = at;
      if (!find.test(input)) return false;
      last = find.lastIndex;
      found.ranges.push([offset + at, offset + last]);
      if (input.slice(at, last).includes("\n")) spans.push([at, last]);
      return true;
    }
    for (; index < claims.length && claims[index]!.from < offset + input.length; index++) {
      const { pattern, from, to } = claims[index]!;
      if (from - offset >= last) tryRival(pattern, from - offset);
      // Inside the last match, a later start can help, and any rival can take it.
      else
        for (let at = last; at <= to - offset;)
          at = rivals.some((rival) => tryRival(rival, at)) ? last : at + 1;
    }
    return { index, spans };
  }

  function addRivals() {
    claims.sort((a, b) => a.from - b.from || a.pattern.rival - b.pattern.rival);
    // A match that spans lines must not use up the start of a match on the next line.
    let index = 0;
    let line = 0;
    for (const [start, end] of tryClaims(text, 0, 0).spans) {
      line = Math.max(line, text.lastIndexOf("\n", start) + 1);
      while (line < end) {
        const newline = text.indexOf("\n", line);
        const stop = newline < 0 ? text.length : newline;
        while (index < claims.length && claims[index]!.from < line) index++;
        index = tryClaims(text.slice(line, stop), line, index).index;
        line = stop + 1;
      }
    }
  }

  const readHeadings = new Map<string, ReadonlyArray<CompiledField>>();
  /** The fields that a table heading names. A streamed or scrolled table asks for each many times. */
  function readHeading(heading: string) {
    let fields = readHeadings.get(heading);
    if (!fields) {
      if (readHeadings.size === maxHeadings) readHeadings.clear();
      readHeadings.set(heading, (fields = parseHeading(heading)));
    }
    return fields;
  }
  function parseHeading(heading: string): ReadonlyArray<CompiledField> {
    if (heading.length < 2 || heading.length > 80 || !/[a-z]/i.test(heading)) return [];
    const key = heading
      .replace(/\([^)]{1,30}\)/g, "")
      .replace(/["'\x60*#[\]]/g, "")
      .trim()
      .replace(/[.:]$/, "")
      .replace(/([a-z])([A-Z])/g, "$1 $2");
    const keyCodes = readCodes(key);
    const fields = new Set<CompiledField>();
    for (let i = 0; i < key.length; i++)
      if (i === 0 || " _./-".includes(key[i - 1]!))
        trie.walk(keyCodes, i, (entries, _start, end) => {
          for (const { field } of entries)
            if (field && labelEnd(field, keyCodes, end) === key.length) fields.add(field);
        });
    return [...fields];
  }

  // Each row of a file is read with the same few lines above it.
  let above: { text: string; table: Table | undefined; names: string[]; insert: boolean } = {
    text: "",
    table: undefined,
    names: [],
    insert: false,
  };
  function continueAbove(lines: string, headings: readonly number[]) {
    if (above.text !== lines)
      above = {
        text: lines,
        ...readTableAbove(lines, readHeading),
        insert: /\binsert\b/i.test(lines),
      };
    for (const name of above.names) found.onName?.(name);
    if (above.table) addTableValues(text, headings, above.table, readHeading, found);
    if (!above.insert) return;
    const lead = lines + "\n";
    const both: Found = { ranges: [], onName: found.onName };
    addInsertValues(lead + text, readHeading, both);
    for (const [start, end] of both.ranges)
      if (start >= lead.length) found.ranges.push([start - lead.length, end - lead.length]);
  }

  function detect(input: string, context?: BroadcastTextContext) {
    if (!input) return noRanges;
    text = input;
    codes = readCodes(input);
    const ranges: Range[] = [];
    found = { ranges, onName: context?.onName };
    nameRanges = [];
    insertSeen = false;
    ends.fill(0);
    const learned = context?.names?.size ? context.names : undefined;
    learned?.addStarts(filter);
    ownNames.reset();
    learned?.reset();
    const headings = scan(input.length, learned);
    if (claims.length) {
      addRivals();
      claims = [];
    }
    if (hasFields) {
      if (context?.label)
        for (const field of readHeading(context.label)) addCell(found, field, input, 0);
      if (headings.length) addTableValues(input, headings, undefined, readHeading, found);
      if (insertSeen) addInsertValues(input, readHeading, found);
      if (context?.above) continueAbove(context.above, headings);
    }
    for (const range of nameRanges) ranges.push(range);
    text = "";
    return merge(ranges);
  }
  return Object.assign(detect, {
    nameMayContinue: (before: string) => ownNames.mayContinue(before),
  });
}

const maxNames = 200;
const maxShortTexts = 1000;
const shortTextLength = 48;

/** A part of a text that was scanned, and that can be used again while it does not change. */
interface ScannedPart {
  readonly text: string;
  /** Whether more text can follow it without a change to what is in it. */
  readonly closed: boolean;
  ranges: BroadcastRanges;
  readonly names: readonly string[];
}

/** What a text has to hide. Given back for the next version of the text, it saves work. */
export interface BroadcastScan {
  readonly ranges: BroadcastRanges;
  /** The names that labels in the text identified, and those that were not known before. */
  readonly names: ReadonlySet<string>;
  readonly added: readonly string[];
  readonly parts: readonly ScannedPart[];
  /** Changes when a name is learned. An older scan may miss that name. */
  readonly version: number;
}

const noNames: ReadonlySet<string> = new Set();

/** A label or the lines above count for the whole text, so then it has no parts to use again. */
const readsAround = (context?: BroadcastTextContext) => !!(context?.label || context?.above);

/** Hides a full name everywhere once a label has identified it, like `Patient: Ann Lee`. */
export function createNameMemory(detect: BroadcastDetector) {
  const names = new NameFinder();
  const nameMayContinue = (text: string) =>
    names.mayContinue(text) || (detect.nameMayContinue?.(text) ?? false);
  let version = 0;
  // A page repeats its short texts, such as "Open" and "3h".
  const shortTexts = new Map<string, BroadcastScan>();

  function scanPart(text: string, start: number, closed: boolean, context?: BroadcastTextContext) {
    const found: string[] = [];
    const ranges = detect(text, { ...context, names, onName: (name) => found.push(name) });
    return { text, closed, ranges: start ? shift(ranges, start) : ranges, names: found };
  }

  function scanParts(text: string, context?: BroadcastTextContext, previous?: BroadcastScan) {
    if (readsAround(context)) return [scanPart(text, 0, false, context)];
    const parts: ScannedPart[] = [];
    let start = 0;
    if (previous?.version === version)
      for (const part of previous.parts) {
        const end = start + part.text.length;
        if (!part.closed && end !== text.length) break;
        // Far faster than `startsWith`, which compares one character at a time.
        if (text.slice(start, end) !== part.text) break;
        parts.push(part);
        start = end;
      }
    while (start < text.length) {
      const end = partEnd(text, start, nameMayContinue);
      parts.push(scanPart(text.slice(start, end), start, end < text.length));
      start = end;
    }
    return parts;
  }

  /** Whether `name` is in `part` where nothing is hidden yet. */
  function isVisible(name: string, { text, ranges }: ScannedPart, start: number) {
    const folded = foldCase(text);
    if (folded.length !== text.length || !isAscii(name)) return true;
    const wanted = foldCase(name);
    const first = wanted.split(" ", 1)[0]!;
    for (let at = folded.indexOf(first); at >= 0; at = folded.indexOf(first, at + 1)) {
      const from = start + at;
      const isHidden = ranges.some(([s, e]) => s <= from && e >= from + wanted.length);
      if (!isHidden || !folded.startsWith(wanted, at)) return true;
    }
    return false;
  }

  function find(
    text: string,
    context?: BroadcastTextContext,
    previous?: BroadcastScan,
  ): BroadcastScan {
    const parts = scanParts(text, context, previous);
    const found = parts.some((part) => part.names.length)
      ? new Set(parts.flatMap((part) => part.names))
      : noNames;
    const added = [...found].filter((name) => !names.has(name));
    if (added.length) {
      version++;
      // A name that is still being written, such as "Ann Le", gives way to the longer one.
      let deleted = false;
      for (const old of previous?.names ?? [])
        if (!found.has(old) && added.some((name) => name.startsWith(old))) {
          names.delete(old);
          deleted = true;
        }
      for (const name of added) names.add(name);
      for (const oldest of names) {
        if (names.size <= maxNames) break;
        names.delete(oldest);
        deleted = true;
      }
      let start = 0;
      for (const part of parts) {
        if (deleted || added.some((name) => isVisible(name, part, start)))
          part.ranges = scanPart(part.text, start, part.closed, context).ranges;
        start += part.text.length;
      }
    }
    const ranges = parts.length === 1 ? parts[0]!.ranges : parts.flatMap((part) => part.ranges);
    return {
      ranges,
      names: found,
      added,
      parts: readsAround(context) ? [] : parts,
      version,
    };
  }

  return {
    get version() {
      return version;
    },
    /** Like the detector. `previous` is the scan of this text before it changed. */
    find(text: string, context?: BroadcastTextContext, previous?: BroadcastScan) {
      if (text.length > shortTextLength || readsAround(context))
        return find(text, context, previous);
      const known = shortTexts.get(text);
      if (known?.version === version) return known;
      const scan = find(text, context, previous);
      if (shortTexts.size === maxShortTexts) shortTexts.clear();
      // A name in it must be learned again once it is forgotten.
      if (!scan.names.size) shortTexts.set(text, scan);
      return scan;
    },
  };
}

function shift(ranges: BroadcastRanges, by: number) {
  return ranges.map(([start, end]): Range => [start + by, end + by]);
}
