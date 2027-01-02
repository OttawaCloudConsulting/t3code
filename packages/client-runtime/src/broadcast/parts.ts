// A shorter text is scanned faster than it is split.
const minPartLength = 400;
// What follows one of these, on any later line, can belong to it. All other matches, except a
// name, a private key and an insert statement, end before a blank line.
const unfinished = /(?:bearer|key|token|password|secret)["']?\s*$|[:=]\s*["']?\s*$/i;

/**
 * Where the part of `text` from `start` ends, so that nothing to hide reaches from it into the
 * next part. Parts end after a blank line. Returns the end of the text if there is no such place.
 */
export function partEnd(text: string, start: number, nameMayContinue: (text: string) => boolean) {
  for (let from = start + minPartLength; ;) {
    const blank = text.indexOf("\n\n", from);
    if (blank < 0) return text.length;
    const part = text.slice(start, blank);
    if (part.includes("-----BEGIN") || /insert/i.test(part)) return text.length;
    from = blank + 2;
    const tail = part.slice(-100).trimEnd();
    if (!unfinished.test(tail) && !nameMayContinue(tail)) return from;
  }
}
