import {
  foldedLetterCode,
  isSpace,
  isWord,
  lowSurrogateCode,
  underscoreCode,
  wideCode,
} from "./codes.ts";
import { codesLike, WordTrie } from "./labels.ts";
import { codesWhere, symbolHere, wordHere, type PlaceFilter } from "./places.ts";
import type { Range } from "./values.ts";

interface NameGroup {
  /** The longest first. */
  readonly names: string[];
  /** Matches any of the names. Built only for a text that `matchName` cannot decide on. */
  find?: RegExp | undefined;
}

const symbolCodes = codesWhere((code) => !isWord(code));
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const letter = "[\\p{L}\\p{M}\\p{N}_]";

function namePattern(names: readonly string[], flags: string) {
  const alternatives = names.map((name) => escape(name).replaceAll(" ", "\\s+"));
  return new RegExp(`(?<!${letter})(?:${alternatives.join("|")})(?!${letter})`, flags);
}

const startsWithLetter = new RegExp(`^${letter}`, "u");
/** Whether the character that starts at `at`, which is not in ASCII, is part of a word. */
const isLetterAt = (text: string, at: number) => startsWithLetter.test(text.slice(at, at + 2));

const unsure = -2;
/**
 * Where `name` ends if it is at `at`, or -1. It does what `namePattern` does, because browsers take
 * longer to compile an expression than to read a whole page for a name.
 */
function matchName(name: string, text: string, codes: Uint8Array, at: number) {
  let end = at;
  for (let i = 0; i < name.length; i++) {
    const wanted = name.charCodeAt(i);
    const code = codes[end]!;
    if (wanted === 32) {
      if (!isSpace(code)) return -1;
      while (isSpace(codes[end]!)) end++;
      continue;
    }
    const unit = text.charCodeAt(end++);
    if (unit === wanted) continue;
    if (wanted < 128 && code < wideCode) {
      if ((code | 32) !== (wanted | 32) || (code | 32) < 97 || (code | 32) > 122) return -1;
    } else if (wanted < 128 || code < wideCode) {
      return code === foldedLetterCode ? unsure : -1;
    } else if (text[end - 1]!.toLowerCase() !== name[i]!.toLowerCase()) return unsure;
  }
  if (isWord(codes[end]!)) return -1;
  return codes[end]! >= wideCode && isLetterAt(text, end) ? -1 : end;
}

/** The name with `s` and `k` for the two letters outside ASCII that are the same without regard to case. */
const plain = (name: string) => name.replaceAll("\u017f", "s").replaceAll("\u212a", "k");
// Only these are sure to have one form in each case, so only these can be compared after `foldCase`.
export const isAscii = (text: string) => !/[^\0-\x7f]/.test(text);
/** For a search without regard to case. */
export const foldCase = (text: string) => plain(text).toLowerCase();
/** The letters and digits that all names which can match at one place start with. */
const startOf = (name: string) => /^[a-z\d]*/i.exec(name)![0].toLowerCase();

/** Finds whole names in a text, without regard to case or the kind of space between words. */
export class NameFinder {
  readonly #groups = new Map<string, NameGroup>();
  /** The names that start with another character than a plain letter or digit. */
  #symbolNames: NameGroup | undefined;
  readonly #trie = new WordTrie<NameGroup>();
  readonly #names = new Set<string>();
  /** The words that are followed by another one. Read from the names when needed. */
  #innerWords: Set<string> | undefined;
  /** Whether a character outside ASCII starts a name, for those seen so far. */
  readonly #starts = new Map<number, boolean>();
  #first: RegExp | undefined;
  #filter: PlaceFilter | undefined;
  #newStarts: string[] = [];
  #end = 0;

  constructor(names: Iterable<string> = []) {
    for (const name of names) this.add(name.trim().replace(/\s+/g, " "));
  }

  get size() {
    return this.#names.size;
  }

  /** The names, from the first one that was added. */
  [Symbol.iterator]() {
    return this.#names.values();
  }

  add(name: string) {
    if (!name || this.#names.has(name)) return;
    this.#names.add(name);
    this.#innerWords = undefined;
    this.#first = undefined;
    this.#starts.clear();
    name = plain(name);
    const start = startOf(name);
    let group = this.#groups.get(start);
    if (!group) {
      group = { names: [] };
      this.#groups.set(start, group);
      this.#newStarts.push(start);
      if (start) this.#trie.add(start, group);
      else this.#symbolNames = group;
    }
    const longer = group.names.findIndex((other) => other.length < name.length);
    group.names.splice(longer < 0 ? group.names.length : longer, 0, name);
    group.find = undefined;
  }

  has(name: string) {
    return this.#names.has(name);
  }

  /** Whether a name can start in `text` and go on after it. */
  mayContinue(text: string) {
    this.#innerWords ??= new Set(
      [...this.#names].flatMap((name) => foldCase(name).split(" ").slice(0, -1)),
    );
    const folded = foldCase(text);
    for (const word of this.#innerWords)
      if (folded.endsWith(word) || (!isAscii(word) && !isAscii(text.slice(-1)))) return true;
    return false;
  }

  delete(name: string) {
    if (!this.#names.delete(name)) return;
    this.#innerWords = undefined;
    name = plain(name);
    const group = this.#groups.get(startOf(name))!;
    group.names.splice(group.names.indexOf(name), 1);
    group.find = undefined;
  }

  /** Lets `filter` find the places where the names start. It is cheap if it already does. */
  addStarts(filter: PlaceFilter) {
    if (this.#filter !== filter) {
      this.#filter = filter;
      this.#newStarts = [...this.#groups.keys()];
    }
    for (const start of this.#newStarts) {
      if (start)
        filter.add(wordHere, codesLike(start[0]!), start[1] ? codesLike(start[1]) : undefined);
      else {
        filter.add(symbolHere, symbolCodes);
        filter.add(wordHere, [underscoreCode]);
      }
    }
    // The letters s and k can be written with these.
    if (this.#newStarts.length) filter.add(symbolHere, [foldedLetterCode]);
    this.#newStarts = [];
  }

  /** Call this before the places of a new text. */
  reset() {
    this.#end = 0;
  }

  #try(group: NameGroup, text: string, codes: Uint8Array, at: number, ranges: Range[]) {
    if (at < this.#end || !group.names.length) return;
    const before = at > 0 ? codes[at - 1]! : 0;
    if (isWord(before)) return;
    // V8 misses some letters when `$` follows the set, so this looks from the letter's start.
    const isPair = before === lowSurrogateCode && at > 1 && text.codePointAt(at - 2)! > 0xffff;
    if (before >= wideCode && isLetterAt(text, at - (isPair ? 2 : 1))) return;
    for (const name of group.names) {
      let end = matchName(name, text, codes, at);
      if (end === unsure) {
        const find = (group.find ??= namePattern(group.names, "iuy"));
        find.lastIndex = at;
        end = find.test(text) ? find.lastIndex : -1;
        if (end < 0) return;
      }
      if (end < 0) continue;
      this.#end = end;
      ranges.push([at, end]);
      return;
    }
  }

  /** Looks for a name that starts with the word at `at`. */
  atWord(text: string, codes: Uint8Array, at: number, ranges: Range[]) {
    if (codes[at] === underscoreCode) this.atSymbol(text, codes, at, ranges);
    if (!this.#trie.canStart(codes, at)) return;
    this.#trie.walk(codes, at, (groups, start, end) => {
      if (codes[end] === underscoreCode || !isWord(codes[end]!))
        for (const group of groups) this.#try(group, text, codes, start, ranges);
    });
  }

  /** Looks for a name that starts with the character at `at`, which is not a plain letter. */
  atSymbol(text: string, codes: Uint8Array, at: number, ranges: Range[]) {
    const group = this.#symbolNames;
    if (!group?.names.length || codes[at] === lowSurrogateCode) return;
    const unit = text.charCodeAt(at);
    let starts = this.#starts.get(unit);
    // The first half of a pair does not tell which character it is.
    if (starts === undefined || (unit >= 0xd800 && unit < 0xdc00)) {
      const first = group.names.map((name) => escape(String.fromCodePoint(name.codePointAt(0)!)));
      this.#first ??= new RegExp(`^(?:${first.join("|")})`, "iu");
      starts = this.#first.test(text.slice(at, at + 2));
      this.#starts.set(unit, starts);
    }
    if (starts) this.#try(group, text, codes, at, ranges);
  }

  /** All names in a text that has a character which only without regard to case is s or k. */
  findFolded(text: string): Range[] {
    if (!this.#names.size) return [];
    return Array.from(
      text.matchAll(
        namePattern(
          [...this.#names].sort((a, b) => b.length - a.length),
          "giu",
        ),
      ),
      (match) => [match.index, match.index + match[0].length],
    );
  }
}
