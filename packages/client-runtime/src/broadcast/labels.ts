import { labelCode } from "./codes.ts";

// A detector is made again when the user changes a setting. The labels stay the same.
const expanded = new Map<string, string[]>();

/**
 * Every text a field's label matches, in the order its expression tries them. A space stands for
 * one of ` ._-`, or for nothing when the returned text leaves it out.
 */
export function expandLabel(source: string): string[] {
  const known = expanded.get(source);
  if (known) return known;
  let at = 0;
  function alternatives(): string[] {
    const result = sequence();
    while (source[at] === "|") {
      at++;
      result.push(...sequence());
    }
    return result;
  }
  function sequence(): string[] {
    let result = [""];
    while (at < source.length && source[at] !== "|" && source[at] !== ")") {
      let part: string[];
      if (source.startsWith("(?:", at)) {
        at += 3;
        part = alternatives();
        at++;
      } else if (source[at] === "[") {
        const end = source.indexOf("]", at);
        part = Array.from(source.slice(at + 1, end));
        at = end + 1;
      } else if (source[at] === " ") {
        part = [" ", ""];
        at++;
      } else {
        if (source[at] === "\\") at++;
        part = [source[at++]!];
      }
      if (source[at] === "?") {
        part.push("");
        at++;
      }
      result = result.flatMap((before) => part.map((after) => before + after));
    }
    return result;
  }
  const words = alternatives();
  expanded.set(source, words);
  return words;
}

// Letters, digits and one class for ` ._-`. Other characters get a class when a word needs one.
const classes = new Uint8Array(256);
const separatorClass = 37;
let classCount = separatorClass + 1;
for (let i = 0; i < 26; i++) classes[97 + i] = classes[65 + i] = i + 1;
for (let i = 0; i < 10; i++) classes[48 + i] = 27 + i;
for (const char of " ._-") classes[char.charCodeAt(0)] = separatorClass;

function classOf(char: string) {
  const code = labelCode(char);
  // The classes of a word's first two characters index a table of 64 by 64.
  if (!classes[code]) {
    if (classCount === 64)
      throw new Error(`Broadcast mode labels use too many characters: ${char}`);
    classes[code] = classCount++;
  }
  return classes[code]!;
}

/** The codes that a word can have at a place where it has `char`. */
export function codesLike(char: string) {
  const class_ = classOf(char);
  const codes: number[] = [];
  for (let code = 0; code < 256; code++) if (classes[code] === class_) codes.push(code);
  return codes;
}

/** Finds which of many words start at one place, without regard to case or kind of separator. */
export class WordTrie<Entry> {
  readonly #pairs = new Uint16Array(4096);
  // Whether a word can start with three classes. Only the last five bits of each count.
  readonly #triples = new Uint8Array(32_768);
  readonly #classes = [0];
  readonly #children = [0];
  readonly #siblings = [0];
  readonly #entries: Array<Entry[] | undefined> = [undefined];
  readonly #singles: Array<Entry[] | undefined> = Array.from({ length: 64 }, () => undefined);

  // The last word's classes, and the node after each. The next word often starts the same.
  readonly #path: number[] = [];
  readonly #nodes: number[] = [];

  add(word: string, entry: Entry) {
    const path = this.#path;
    const nodes = this.#nodes;
    let same = true;
    for (let i = 0; i < word.length; i++) {
      const next = classOf(word[i]!);
      same &&= path[i] === next;
      if (same) continue;
      path[i] = next;
      if (i === 1) nodes[1] = this.#pairs[path[0]! * 64 + next] ||= this.#addNode(0, 0);
      else if (i > 1) nodes[i] = this.#child(nodes[i - 1]!, next);
      if (i === 2)
        this.#triples[((path[0]! & 31) << 10) | ((path[1]! & 31) << 5) | (next & 31)] = 1;
    }
    path.length = word.length;
    if (word.length > 2) return void (this.#entries[nodes[word.length - 1]!] ??= []).push(entry);
    const pair = ((path[0]! & 31) << 10) | (((path[1] ?? 0) & 31) << 5);
    this.#triples.fill(1, pair, pair + (word.length > 1 ? 32 : 1024));
    if (word.length > 1) (this.#entries[nodes[1]!] ??= []).push(entry);
    else (this.#singles[path[0]!] ??= []).push(entry);
  }

  #child(parent: number, nodeClass: number) {
    let child = this.#children[parent]!;
    while (child && this.#classes[child] !== nodeClass) child = this.#siblings[child]!;
    return child || (this.#children[parent] = this.#addNode(nodeClass, this.#children[parent]!));
  }

  #addNode(nodeClass: number, sibling: number) {
    this.#children.push(0);
    this.#siblings.push(sibling);
    this.#entries.push(undefined);
    return this.#classes.push(nodeClass) - 1;
  }

  /** Whether a word may start at `start`. False for most places. */
  canStart(codes: Uint8Array, start: number) {
    const first = classes[codes[start]!]! & 31;
    const second = classes[codes[start + 1]!]! & 31;
    // Past the end of the text, any class will do.
    return this.#triples[(first << 10) | (second << 5) | (classes[codes[start + 2]!]! & 31)] === 1;
  }

  /** Calls `found` with the entries of each word at `start`, and the word's end. */
  walk(
    codes: Uint8Array,
    start: number,
    found: (entries: Entry[], start: number, end: number) => void,
  ) {
    const first = classes[codes[start]!]!;
    const single = this.#singles[first];
    if (single) found(single, start, start + 1);
    let node = this.#pairs[first * 64 + classes[codes[start + 1]!]!]!;
    for (let end = start + 2; node; end++) {
      const entries = this.#entries[node];
      if (entries) found(entries, start, end);
      const next = classes[codes[end]!]!;
      node = this.#children[node]!;
      while (node && this.#classes[node] !== next) node = this.#siblings[node]!;
    }
  }
}
