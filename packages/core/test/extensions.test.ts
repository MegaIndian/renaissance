import { describe, expect, it, vi } from 'vitest';

import { createExtensionRegistry } from '../src/extensions';

interface Slots {
  menu: { id: string; order?: number; label: string };
  row: { id: string; order?: number; title: string };
}

describe('extension registry', () => {
  it('lists a slot in order, then by id, and keeps slots apart', () => {
    const registry = createExtensionRegistry<Slots>();
    registry.register('menu', { id: 'b', label: 'B' });
    registry.register('menu', { id: 'a', label: 'A' });
    registry.register('menu', { id: 'z', label: 'Z', order: 1 });
    registry.register('row', { id: 'r', title: 'R' });
    expect(registry.list('menu').map((e) => e.id)).toEqual(['z', 'a', 'b']);
    expect(registry.list('row').map((e) => e.id)).toEqual(['r']);
  });

  it('refuses a duplicate id in the same slot', () => {
    const registry = createExtensionRegistry<Slots>();
    registry.register('menu', { id: 'a', label: 'A' });
    expect(() => registry.register('menu', { id: 'a', label: 'again' })).toThrow(/already/);
    expect(() => registry.register('row', { id: 'a', title: 'A' })).not.toThrow();
  });

  it('removes an entry once, notifies listeners, and keeps the list stable between changes', () => {
    const registry = createExtensionRegistry<Slots>();
    const listener = vi.fn();
    const stop = registry.subscribe(listener);
    expect(registry.list('menu')).toBe(registry.list('menu'));
    const remove = registry.register('menu', { id: 'a', label: 'A' });
    const before = registry.list('menu');
    expect(registry.list('menu')).toBe(before);
    remove();
    remove();
    expect(registry.list('menu')).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
    registry.register('menu', { id: 'b', label: 'B' });
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
