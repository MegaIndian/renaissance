/**
 * Multi-select over a list of songs (F16): which rows are picked, the anchor a range starts from,
 * and the end a keyboard range has reached. Framework-free and keyed by strings, so a list keys its
 * rows however it must (a track id, a playlist entry id, a queue slot) and web and mobile share it.
 *
 * A range (Shift-click, Shift+arrow) is the rows between the anchor and the end, added to what was
 * picked before the range began (`base`), so moving the end back shrinks the range again, as in a
 * file manager.
 */
export interface Selection {
  /** Selection mode is on: the rows show their checkboxes and a tap picks instead of playing. */
  readonly active: boolean;
  readonly keys: ReadonlySet<string>;
  readonly anchor: string | null;
  /** Where a keyboard range has reached; the anchor when no range is open. */
  readonly end: string | null;
  /** What was picked before the open range began. */
  readonly base: ReadonlySet<string>;
}

const none: ReadonlySet<string> = new Set();

export const emptySelection: Selection = {
  active: false,
  keys: none,
  anchor: null,
  end: null,
  base: none,
};

export function enterSelection(selection: Selection): Selection {
  return selection.active ? selection : { ...selection, active: true };
}

export function exitSelection(): Selection {
  return emptySelection;
}

/** Pick or unpick one row; it becomes the anchor for the next range. */
export function toggleKey(selection: Selection, key: string): Selection {
  const keys = new Set(selection.keys);
  if (keys.has(key)) keys.delete(key);
  else keys.add(key);
  return { active: true, keys, anchor: key, end: key, base: keys };
}

function between(order: readonly string[], from: string, to: string): string[] {
  const a = order.indexOf(from);
  const b = order.indexOf(to);
  if (a < 0 || b < 0) return b < 0 ? [] : [to];
  return order.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/** Shift-click: the rows from the anchor to this one join what was picked before the range. */
export function selectRange(
  selection: Selection,
  order: readonly string[],
  key: string,
): Selection {
  const anchor =
    selection.anchor !== null && order.includes(selection.anchor) ? selection.anchor : key;
  const keys = new Set(selection.base);
  for (const k of between(order, anchor, key)) keys.add(k);
  return { active: true, keys, anchor, end: key, base: selection.base };
}

/**
 * Shift+arrow: move the range's end one row (`step` -1 up, +1 down) from `from` (the focused row)
 * and select from the anchor to it. Returns the new end too, so the screen can move focus there.
 */
export function extendRange(
  selection: Selection,
  order: readonly string[],
  from: string,
  step: 1 | -1,
): { selection: Selection; end: string } {
  const at = order.indexOf(from);
  if (at < 0) return { selection, end: from };
  // The first Shift+arrow on a row nobody picked yet starts the range there.
  const fresh =
    selection.anchor === null || !order.includes(selection.anchor) || selection.end !== from;
  const start = fresh
    ? { ...selection, anchor: from, end: from, base: withoutKey(selection.keys, from) }
    : selection;
  const end = order[Math.min(order.length - 1, Math.max(0, at + step))] ?? from;
  return { selection: selectRange(start, order, end), end };
}

function withoutKey(keys: ReadonlySet<string>, key: string): ReadonlySet<string> {
  if (!keys.has(key)) return keys;
  const next = new Set(keys);
  next.delete(key);
  return next;
}

export function selectAll(selection: Selection, order: readonly string[]): Selection {
  const keys = new Set(order);
  return { active: true, keys, anchor: selection.anchor, end: selection.anchor, base: keys };
}

/** Unpick everything, staying in selection mode. */
export function clearSelection(selection: Selection): Selection {
  return { active: selection.active, keys: none, anchor: null, end: null, base: none };
}

/** Drop rows the list no longer has (a song left the playlist, the queue moved on). */
export function pruneSelection(selection: Selection, order: readonly string[]): Selection {
  const present = new Set(order);
  const gone = [...selection.keys].some((k) => !present.has(k));
  const anchorGone = selection.anchor !== null && !present.has(selection.anchor);
  if (!gone && !anchorGone) return selection;
  const keep = (set: ReadonlySet<string>) => new Set([...set].filter((k) => present.has(k)));
  const anchor = anchorGone ? null : selection.anchor;
  return {
    active: selection.active,
    keys: keep(selection.keys),
    anchor,
    end: anchor,
    base: keep(selection.base),
  };
}

/** The picked keys in list order, which is the order bulk actions use. */
export function selectedKeys(selection: Selection, order: readonly string[]): string[] {
  return order.filter((k) => selection.keys.has(k));
}

/**
 * One Undo for a bulk action made of several steps: the steps undo in reverse order, once. A second
 * call does nothing, so a double tap on the toast's Undo cannot undo twice.
 */
export function undoOnce(steps: readonly (() => void)[]): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    for (let i = steps.length - 1; i >= 0; i--) steps[i]?.();
  };
}

/** The songs a bulk Favourite or Unfavourite changes: those not already in that state. */
export function favoriteChanges<T extends { isFavorite?: boolean | undefined }>(
  items: readonly T[],
  favorite: boolean,
): T[] {
  return items.filter((item) => Boolean(item.isFavorite) !== favorite);
}

/** Queue positions to remove, largest first, so each removal leaves the others' positions alone. */
export function removalOrder(indices: readonly number[]): number[] {
  return [...new Set(indices)].filter((i) => i >= 0).sort((a, b) => b - a);
}

/**
 * Where removed queue songs go back on Undo: their old positions, in ascending order, but never at
 * or before the song now playing (the queue may have moved on since), and never on top of each other.
 */
export function reinsertionTargets(indices: readonly number[], currentIndex: number): number[] {
  const targets: number[] = [];
  let floor = currentIndex + 1;
  for (const index of [...new Set(indices)].filter((i) => i >= 0).sort((a, b) => a - b)) {
    const at = Math.max(index, floor);
    targets.push(at);
    floor = at + 1;
  }
  return targets;
}

/** Run `task` over `items` with at most `limit` running at once; results keep the items' order. */
export async function settleInPool<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { status: 'fulfilled', value: await task(items[i] as T) };
      } catch (reason) {
        results[i] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}
