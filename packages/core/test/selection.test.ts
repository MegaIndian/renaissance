import { describe, expect, it, vi } from 'vitest';

import {
  clearSelection,
  emptySelection,
  enterSelection,
  exitSelection,
  extendRange,
  favoriteChanges,
  pruneSelection,
  removalOrder,
  selectAll,
  selectRange,
  selectedKeys,
  toggleKey,
  undoOnce,
} from '../src/selection';
import type { Selection } from '../src/selection';

const order = ['a', 'b', 'c', 'd', 'e', 'f'];
const picked = (s: Selection) => selectedKeys(s, order);

describe('selection', () => {
  it('enters and exits selection mode', () => {
    const on = enterSelection(emptySelection);
    expect(on.active).toBe(true);
    expect(enterSelection(on)).toBe(on);
    expect(exitSelection()).toEqual(emptySelection);
  });

  it('toggles one row and makes it the anchor', () => {
    const s = toggleKey(emptySelection, 'c');
    expect(s.active).toBe(true);
    expect(picked(s)).toEqual(['c']);
    expect(s.anchor).toBe('c');
    expect(picked(toggleKey(s, 'c'))).toEqual([]);
  });

  it('selects a range from the anchor, in either direction', () => {
    const s = toggleKey(emptySelection, 'b');
    expect(picked(selectRange(s, order, 'e'))).toEqual(['b', 'c', 'd', 'e']);
    const back = toggleKey(emptySelection, 'e');
    expect(picked(selectRange(back, order, 'c'))).toEqual(['c', 'd', 'e']);
  });

  it('moves the end of a range without losing what was picked before it', () => {
    let s = toggleKey(emptySelection, 'a');
    s = toggleKey(s, 'd');
    s = selectRange(s, order, 'f');
    expect(picked(s)).toEqual(['a', 'd', 'e', 'f']);
    // A second Shift-click nearer the anchor shrinks the range, the earlier pick stays.
    s = selectRange(s, order, 'e');
    expect(picked(s)).toEqual(['a', 'd', 'e']);
  });

  it('starts a range at the clicked row when there is no anchor', () => {
    expect(picked(selectRange(emptySelection, order, 'c'))).toEqual(['c']);
  });

  it('extends and shrinks a range with Shift+arrow from the focused row', () => {
    let r = extendRange(enterSelection(emptySelection), order, 'b', 1);
    expect(r.end).toBe('c');
    expect(picked(r.selection)).toEqual(['b', 'c']);
    r = extendRange(r.selection, order, 'c', 1);
    expect(picked(r.selection)).toEqual(['b', 'c', 'd']);
    r = extendRange(r.selection, order, 'd', -1);
    expect(picked(r.selection)).toEqual(['b', 'c']);
    r = extendRange(r.selection, order, 'c', -1);
    r = extendRange(r.selection, order, 'b', -1);
    expect(r.end).toBe('a');
    expect(picked(r.selection)).toEqual(['a', 'b']);
  });

  it('stops a keyboard range at the ends of the list', () => {
    const r = extendRange(enterSelection(emptySelection), order, 'f', 1);
    expect(r.end).toBe('f');
    expect(picked(r.selection)).toEqual(['f']);
    expect(extendRange(emptySelection, order, 'zz', 1).selection).toBe(emptySelection);
  });

  it('starts a new keyboard range when focus moved away from the old end', () => {
    let s = toggleKey(emptySelection, 'a');
    const r = extendRange(s, order, 'd', 1);
    expect(picked(r.selection)).toEqual(['a', 'd', 'e']);
    s = r.selection;
    expect(s.anchor).toBe('d');
  });

  it('selects all and clears, staying in selection mode', () => {
    const all = selectAll(enterSelection(emptySelection), order);
    expect(picked(all)).toEqual(order);
    const cleared = clearSelection(all);
    expect(cleared.active).toBe(true);
    expect(picked(cleared)).toEqual([]);
  });

  it('drops rows the list no longer has', () => {
    const s = selectRange(toggleKey(emptySelection, 'b'), order, 'd');
    const pruned = pruneSelection(s, ['a', 'c', 'd']);
    expect(selectedKeys(pruned, ['a', 'c', 'd'])).toEqual(['c', 'd']);
    expect(pruned.anchor).toBeNull();
    expect(pruneSelection(pruned, ['a', 'c', 'd'])).toBe(pruned);
  });

  it('lists picks in list order, not pick order', () => {
    let s = toggleKey(emptySelection, 'e');
    s = toggleKey(s, 'a');
    expect(picked(s)).toEqual(['a', 'e']);
  });
});

describe('bulk undo', () => {
  it('undoes every step in reverse order, once', () => {
    const calls: string[] = [];
    const undo = undoOnce([() => calls.push('one'), () => calls.push('two')]);
    undo();
    undo();
    expect(calls).toEqual(['two', 'one']);
  });

  it('accepts no steps', () => {
    const step = vi.fn();
    const undo = undoOnce([step]);
    expect(() => undoOnce([])()).not.toThrow();
    expect(step).not.toHaveBeenCalled();
    undo();
    expect(step).toHaveBeenCalledOnce();
  });

  it('changes only songs not already in the asked favourite state', () => {
    const items = [{ id: 'a', isFavorite: true }, { id: 'b', isFavorite: false }, { id: 'c' }];
    expect(favoriteChanges(items, true).map((x) => x.id)).toEqual(['b', 'c']);
    expect(favoriteChanges(items, false).map((x) => x.id)).toEqual(['a']);
  });

  it('removes queue positions from the back, once each', () => {
    expect(removalOrder([3, 7, 3, 5, -1])).toEqual([7, 5, 3]);
  });
});
