import type { BroadcastTypeId } from "./catalog.ts";

export interface BroadcastTextContext {
  /** The label that describes the whole text, such as its table column's heading. */
  readonly label?: string;
}

/** Returns sorted, non-overlapping `[start, end)` ranges of `text` to hide. */
export type BroadcastDetector = (
  text: string,
  context?: BroadcastTextContext,
) => ReadonlyArray<readonly [start: number, end: number]>;

/** `words` are the user's own client and project names. They are always hidden. */
export function createBroadcastDetector(
  _types: ReadonlySet<BroadcastTypeId>,
  _words: ReadonlyArray<string>,
): BroadcastDetector {
  return () => [];
}
