import {
  digit,
  isWord,
  kinds,
  lineEndCode,
  lower,
  numberSpaceCode,
  other,
  underscore,
  upper,
  wideSpaceCode,
} from "./codes.ts";

/** What can start at a character, judged by the character before it. */
export const wordHere = 1;
/** Inside a word, as in `userEmail` and `user_email`. */
export const innerWordHere = 2;
export const afterDigitHere = 4;
export const symbolHere = 8;
/** A `:` or `=` after a character that can end the name of a secret. */
export const assignmentHere = 16;
/** A `:`, `-` or `.` after a hexadecimal digit. */
export const hexHere = 32;

const isHexKind = (code: number) =>
  kinds[code] === digit || ((code | 32) >= 97 && (code | 32) <= 102);
const spaces = [9, 10, 11, 12, 13, 32, numberSpaceCode, wideSpaceCode, lineEndCode];
const secretEnds = Array.from("ndtyNDTY\"'", (char) => char.charCodeAt(0)).concat(spaces);

// For each pair of codes: in the high byte, what can start at the second one.
let pairsBefore: Uint16Array | undefined;
function readPairsBefore() {
  const pairs = new Uint16Array(65_536).fill(symbolHere << 8);
  for (let before = 0; before < 256; before++) {
    const row = before << 8;
    const kind = kinds[before]!;
    const letter =
      kind === other
        ? wordHere
        : kind === underscore
          ? innerWordHere
          : kind === digit
            ? afterDigitHere
            : 0;
    pairs.fill((kind === lower ? innerWordHere : letter) << 8, row + 65, row + 91);
    pairs.fill(letter << 8, row + 97, row + 123);
    pairs.fill((kind === digit ? 0 : letter) << 8, row + 48, row + 58);
    pairs[row + 95] = (kind === other ? wordHere : 0) << 8;
  }
  for (const code of secretEnds)
    for (const sign of [58, 61]) pairs[(code << 8) | sign]! |= assignmentHere << 8;
  for (let code = 0; code < 256; code++)
    if (isHexKind(code))
      for (const sign of [45, 46, 58]) pairs[(code << 8) | sign]! |= hexHere << 8;
  return pairs;
}

export const placeBits = 26;
let list = new Uint32Array(4096);

/**
 * Finds the few places in a text where something may start, from each character with the ones
 * before and after it. A text is mostly other places, so this decides how fast they are read.
 */
export class PlaceFilter {
  // In the low byte, what the pair can be the start of.
  readonly #pairs = new Uint16Array((pairsBefore ??= readPairsBefore()));

  /** Lets `here` start at any of `first` that one of `second` follows, or at any if that is not given. */
  add(here: number, first: Iterable<number>, second?: Iterable<number>) {
    const next = second && [...second];
    for (const code of first) {
      const row = code << 8;
      if (next) for (const after of next) this.#pairs[row | after]! |= here;
      else for (let after = 0; after < 256; after++) this.#pairs[row | after]! |= here;
    }
  }

  /**
   * The places in a text, in a list that the next call reuses. Each has what may start there above
   * its `placeBits`. The place `length`, where nothing can start, follows them.
   */
  find(codes: Uint8Array, length: number): Uint32Array {
    if (list.length <= length) list = new Uint32Array(length * 2);
    const places = list;
    const pairs = this.#pairs;
    let count = 0;
    let before = pairs[codes[0]!]!;
    for (let i = 0; i < length; i++) {
      const here = pairs[(codes[i]! << 8) | codes[i + 1]!]!;
      const starts = (before >> 8) & here;
      // Each place is written, and kept only if the count moves on. A branch would cost more.
      places[count] = (starts << placeBits) | i;
      count += (starts + 255) >> 8;
      before = here;
    }
    places[count] = length;
    return places;
  }
}

/** The codes for which `matches` holds. */
export function codesWhere(matches: (code: number) => boolean) {
  return Array.from({ length: 256 }, (_, code) => code).filter(matches);
}
export const wordCodes = codesWhere(isWord);
export const digitCodes = codesWhere((code) => kinds[code] === digit);
export const capitalCodes = codesWhere((code) => kinds[code] === upper);
export const letterCodes = codesWhere((code) => kinds[code] === lower || kinds[code] === upper);
export const hexCodes = codesWhere(isHexKind);
