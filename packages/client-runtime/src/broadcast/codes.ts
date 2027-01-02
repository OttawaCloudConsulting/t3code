/**
 * A text as one byte per UTF-16 unit, because reading bytes is twice as fast as reading a string.
 * ASCII keeps its code. Other characters share a few codes, by what they mean to a pattern.
 */
export const wideCode = 128;
export const currencyCode = 129;
export const lineEndCode = 130;
/** U+017F and U+212A, which are the letters s and k without regard to case. */
export const foldedLetterCode = 131;
export const numberSpaceCode = 132;
export const wideSpaceCode = 133;
export const lowSurrogateCode = 134;
let nextCode = lowSurrogateCode + 1;

const wideCodes = new Uint8Array(65_536).fill(wideCode);
wideCodes.fill(wideSpaceCode, 0x2000, 0x200b).fill(lowSurrogateCode, 0xdc00, 0xe000);
for (const code of [0x1680, 0x205f, 0x3000, 0xfeff]) wideCodes[code] = wideSpaceCode;
wideCodes[0xa0] = wideCodes[0x202f] = numberSpaceCode;
wideCodes[0x2028] = wideCodes[0x2029] = lineEndCode;
wideCodes[0xa3] = wideCodes[0x20ac] = currencyCode;
wideCodes[0x17f] = wideCodes[0x212a] = foldedLetterCode;

/** The code of a character in a label. It is the same for both cases of a letter outside ASCII. */
export function labelCode(char: string) {
  const code = char.charCodeAt(0);
  if (code < 128) return code;
  if (wideCodes[code] === wideCode) {
    for (const form of [char, char.toUpperCase()])
      if (form.length === 1) wideCodes[form.charCodeAt(0)] = nextCode;
    nextCode++;
  }
  return wideCodes[code]!;
}

const encoder = new TextEncoder();
let buffer = new Uint8Array(4096);

/** Reads `text` into a buffer that the next call reuses. A zero follows the last code. */
export function readCodes(text: string): Uint8Array {
  const { length } = text;
  if (buffer.length <= length) buffer = new Uint8Array(length * 2);
  const codes = buffer;
  // For a short text, the encoder costs more than the loop.
  const { read, written } = length < 48 ? { read: 0, written: 0 } : encoder.encodeInto(text, codes);
  // A character outside ASCII takes more bytes than units.
  if (read !== length || written !== length) {
    for (let i = 0; i < length; i++) {
      const code = text.charCodeAt(i);
      codes[i] = code < 128 ? code : wideCodes[code]!;
    }
  }
  codes[length] = 0;
  return codes;
}

/** What a code is. The first four kinds can be part of a word, as `\w` and `\b` see it. */
export const lower = 1;
export const upper = 2;
export const digit = 3;
export const underscore = 4;
export const other = 5;
export const kinds = new Uint8Array(256).fill(other);
kinds.fill(lower, 97, 123).fill(upper, 65, 91).fill(digit, 48, 58);
export const underscoreCode = 95;
kinds[underscoreCode] = underscore;

const hexCodes = new Uint8Array(256).fill(1, 48, 58).fill(1, 65, 71).fill(1, 97, 103);

export const isWord = (code: number) => kinds[code]! < other;
export const isDigit = (code: number) => kinds[code] === digit;
const isHex = (code: number) => hexCodes[code] === 1;
export const isSpace = (code: number) =>
  code === 32 ||
  (code >= 9 && code <= 13) ||
  code === numberSpaceCode ||
  code === wideSpaceCode ||
  code === lineEndCode;
const isWordAt = (codes: Uint8Array, at: number) => at >= 0 && isWord(codes[at]!);

/**
 * The functions below find where a pattern can start, given a later character of it. They return
 * the first place from which it could match, or -1. If it does not match there, it does not match
 * at a later place either.
 */

/** A number before the unit at `at`, of at most `limit` characters. */
export function numberStart(codes: Uint8Array, at: number, limit: number, spaces: boolean) {
  const end = at > 0 && isSpace(codes[at - 1]!) ? at - 1 : at;
  let first = -1;
  for (let i = end - 1; i >= 0 && i >= end - limit; i--) {
    const code = codes[i]!;
    if (isDigit(code)) {
      if (!isWordAt(codes, i - 1)) first = i;
    } else if (code !== 44 && code !== 46 && !(spaces && code === numberSpaceCode)) break;
  }
  return first;
}

/** An email address around the `@` at `at`. */
export function emailStart(codes: Uint8Array, at: number) {
  let start = at;
  while (start > 0 && start > at - 64) {
    const code = codes[start - 1]!;
    if (!isWord(code) && code !== 37 && code !== 43 && code !== 45 && code !== 46) break;
    start--;
  }
  return start < at ? start : -1;
}

/** An IPv6 address whose first colon is at `at`. */
export function ipv6Start(codes: Uint8Array, at: number) {
  if (codes[at + 1] !== 58 || !isHex(codes[at + 2]!)) {
    let colons = 1;
    let hex = 0;
    for (let i = at + 1; colons < 3; i++) {
      if (codes[i] === 58) {
        colons++;
        hex = 0;
      } else if (!isHex(codes[i]!) || ++hex > 4) return -1;
    }
  }
  let start = at;
  while (start > 0 && start > at - 4 && isHex(codes[start - 1]!)) start--;
  return start;
}

/** A URL with the `://` at `at`. */
export function schemeStart(codes: Uint8Array, at: number) {
  let first = -1;
  for (let i = at - 1; i >= 0 && i >= at - 25; i--) {
    const kind = kinds[codes[i]!]!;
    if (kind === lower || kind === upper) {
      if (i < at - 1 && !isWordAt(codes, i - 1)) first = i;
    } else if (kind !== digit && codes[i] !== 43 && codes[i] !== 45 && codes[i] !== 46) break;
  }
  return first;
}

/** Whether the lowercase `word` stops at `end`. */
function endsWith(codes: Uint8Array, end: number, word: string) {
  if (end < word.length) return false;
  for (let i = 1; i <= word.length; i++)
    if ((codes[end - i]! | 32) !== word.charCodeAt(word.length - i)) return false;
  return true;
}

function secretNameLength(codes: Uint8Array, end: number) {
  if (end < 5) return 0;
  switch (codes[end - 1]! | 32) {
    case 110:
      return endsWith(codes, end, "token") ? 5 : 0;
    case 116:
      return endsWith(codes, end, "secret") ? 6 : 0;
    case 100:
      return endsWith(codes, end, "password") ? 8 : 0;
    case 121: {
      if (!endsWith(codes, end, "key")) return 0;
      const gap = codes[end - 4] === 45 || codes[end - 4] === underscoreCode ? 1 : 0;
      return endsWith(codes, end - 3 - gap, "api") ? 6 + gap : 0;
    }
    default:
      return 0;
  }
}

/** A name like `my-token` before the `:` or `=` at `at`. */
export function secretStart(codes: Uint8Array, at: number) {
  let end = at;
  while (end > 0 && isSpace(codes[end - 1]!)) end--;
  if (end > 0 && (codes[end - 1] === 34 || codes[end - 1] === 39)) end--;
  const length = secretNameLength(codes, end);
  if (!length) return -1;
  let first = -1;
  for (let i = end - length; i >= 0 && i >= end - length - 64; i--) {
    const word = isWord(codes[i]!);
    if (!word && codes[i] !== 45) break;
    if (word !== isWordAt(codes, i - 1)) first = i;
  }
  return first;
}

/** The domain that holds the label at `at`. */
export function domainStart(codes: Uint8Array, at: number) {
  let start = at;
  // A domain has at most ten labels of 63 characters, an ending of 32, and dots.
  while (start > 0 && start > at - 680) {
    const code = codes[start - 1]!;
    if (!isWord(code) && code !== 45 && code !== 46) break;
    start--;
  }
  return start;
}
