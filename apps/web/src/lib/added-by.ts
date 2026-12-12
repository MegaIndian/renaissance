/**
 * "added by <name>" on albums and songs in advanced mode (F87): who in the house brought an item
 * onto the server with a request, from `GET /collection/added-by`. The hub leaves out what the
 * caller brought in, so nothing is shown for "you": the Mine chip and "In your collection" already
 * mark those, and a list of "added by you" on every row would only repeat it. Simple mode never
 * asks. Only Library and Album import this, so it stays out of the shell.
 */
import { createStore } from '@renaissance/core';
import type { HubClient } from '@renaissance/core';
import type { TFunction } from 'i18next';
import { useEffect } from 'react';

import { hubStore } from './hub';
import { swallow } from './log';
import { useMode } from './mode';
import { useStoreSlice, useStoreValue } from './useStore';

/** Read again at most this often while advanced screens come and go (a Ready adds names). */
export const ADDED_BY_REFRESH_MS = 60_000;

interface AddedByState {
  client: HubClient | null;
  at: number;
  names: ReadonlyMap<string, string>;
}

const EMPTY: ReadonlyMap<string, string> = new Map();

export const addedByStore = createStore<AddedByState>({ client: null, at: 0, names: EMPTY });

/**
 * Asks the hub for the names, once a minute per client at most. Another profile's client starts
 * from nothing, and an answer that arrives after a switch is dropped. An older hub without the
 * route, or the hub away, leaves the rows without names.
 */
export function loadAddedBy(client: HubClient, now = Date.now()): Promise<void> {
  const state = addedByStore.get();
  if (state.client === client && now - state.at < ADDED_BY_REFRESH_MS) return Promise.resolve();
  addedByStore.set({ client, at: now, names: state.client === client ? state.names : EMPTY });
  return client.addedBy().then((list) => {
    if (addedByStore.get().client !== client) return;
    addedByStore.set({ client, at: now, names: new Map(list.map((a) => [a.item, a.name])) });
  }, swallow('added by'));
}

/** The names by Jellyfin item id in advanced mode; none in simple mode. */
export function useAddedBy(): ReadonlyMap<string, string> {
  const advanced = useMode() === 'advanced';
  const client = useStoreSlice(hubStore, (s) => s.client);
  const state = useStoreValue(addedByStore);
  useEffect(() => {
    if (advanced && client) void loadAddedBy(client);
  }, [advanced, client]);
  return advanced && client && state.client === client ? state.names : EMPTY;
}

/** "added by Kevin" for an item someone else brought in, or nothing. */
export function addedByNote(
  names: ReadonlyMap<string, string>,
  id: string,
  t: TFunction,
): string | undefined {
  const name = names.get(id);
  return name ? t('collection.addedBy', { name }) : undefined;
}

/** Tests: forget the names. */
export function resetAddedByForTests(): void {
  addedByStore.set({ client: null, at: 0, names: EMPTY });
}
