/**
 * The internal extension registry (F74, ADR 0037): typed slots that built-in features add to, such
 * as a song menu item or a Home row, so a screen lists what is registered instead of naming every
 * feature. Only code compiled into the app registers; nothing here loads third-party code.
 */

/** What every slot entry carries: a unique id within its slot and an optional sort order. */
export interface ExtensionEntry {
  id: string;
  /** Lower first; entries with the same order sort by id. Default 100. */
  order?: number;
}

export interface ExtensionRegistry<Slots extends { [K in keyof Slots]: ExtensionEntry }> {
  /** Adds an entry; returns the function that removes it. A second entry with the same id throws. */
  register<K extends keyof Slots>(slot: K, entry: Slots[K]): () => void;
  /** The slot's entries in order. The same array until the slot changes, so it can feed a store. */
  list<K extends keyof Slots>(slot: K): readonly Slots[K][];
  /** Called after any slot changes; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

export function createExtensionRegistry<
  Slots extends { [K in keyof Slots]: ExtensionEntry },
>(): ExtensionRegistry<Slots> {
  const slots = new Map<keyof Slots, ExtensionEntry[]>();
  const listeners = new Set<() => void>();
  const empty: readonly never[] = [];
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  const sorted = (entries: ExtensionEntry[]) =>
    [...entries].sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id));

  return {
    register(slot, entry) {
      const current = slots.get(slot) ?? [];
      if (current.some((e) => e.id === entry.id))
        throw new Error(`Extension "${entry.id}" is already registered in ${String(slot)}`);
      slots.set(slot, sorted([...current, entry]));
      notify();
      let registered = true;
      return () => {
        if (!registered) return;
        registered = false;
        slots.set(
          slot,
          (slots.get(slot) ?? []).filter((e) => e !== entry),
        );
        notify();
      };
    },
    list(slot) {
      return (slots.get(slot) ?? empty) as readonly Slots[typeof slot][];
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
