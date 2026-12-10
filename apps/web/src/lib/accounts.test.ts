import type { Session, Track } from '@renaissance/core';
import { accountId } from '@renaissance/core/accounts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { track } from '../test/fakes';
import {
  accountsStore,
  loadPrefs,
  removeSavedAccount,
  signOutOf,
  startAccounts,
  switchAccount,
} from './accounts';
import { startApp } from './app';
import { IndexedDbLibraryStore, dbName, libraryStore } from './library';
import { getPlayer, loadQueue } from './player';
import { adopt, restoreSession, sessionStore } from './session';
import { settingsStore, updateSettings } from './settings';
import { toastStore } from './toast';
import { readRecord, saveSession } from './vault';

const home: Session = {
  server: {
    id: 'music.home:8096',
    kind: 'jellyfin',
    name: 'music.home',
    url: 'https://music.home:8096',
  },
  userId: 'u-sahil',
  userName: 'Sahil',
  token: 'tok-home',
};
const family: Session = {
  server: {
    id: 'jf.family.net',
    kind: 'jellyfin',
    name: 'jf.family.net',
    url: 'https://jf.family.net',
  },
  userId: 'u-mom',
  userName: 'Mom',
  token: 'tok-family',
};

const homeSong = track('h1', { title: 'Home Song' });
const familySong = track('f1', { title: 'Family Song' });

/** Each account's library copy on disk, as an earlier visit left it. */
async function seedLibrary(session: Session, tracks: Track[]): Promise<void> {
  const store = new IndexedDbLibraryStore(dbName(session));
  await store.ready();
  await store.write('track', tracks);
  await store.writeMeta({ syncedAt: new Date().toISOString(), albumArtistIds: [] });
  await store.close();
}

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const titles = (): string[] => libraryStore.get().snapshot.tracks.map((t) => t.title);

/**
 * One browser over a whole story, in order (one test: the shared setup signs out and clears
 * localStorage before each): the single session of an older version migrates, a second account is
 * added by signing in, switching swaps library, settings and volume, the Undo switches back, and
 * sign-out and remove keep the other account. The server is unreachable throughout, so every
 * library on screen comes from its own cache.
 */
describe('several servers and accounts (F3)', () => {
  beforeAll(async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.reject(new TypeError('offline')),
    );
    await seedLibrary(home, [homeSong]);
    await seedLibrary(family, [familySong]);
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it('migrates, adds, switches in place, undoes, signs out and removes', async () => {
    // What an older version left: one session in the vault, the quality and volume per browser.
    await saveSession(home);
    localStorage.setItem('renaissance.volume', '0.3');
    updateSettings({ wifiQuality: 'low', mode: 'advanced' });
    sessionStore.set({
      status: 'loading',
      session: null,
      adapter: null,
      vault: null,
      reason: null,
    });
    startApp({ clear: vi.fn() } as never);
    await restoreSession();

    // First run: the single session becomes the first saved account, with its quality and volume.
    await startAccounts();
    const list = accountsStore.get();
    expect(list.accounts).toHaveLength(1);
    expect(list.active).toBe(accountId(home));
    expect(list.accounts[0]).toMatchObject({ userName: 'Sahil', token: 'tok-home' });
    // The list lives in the vault beside the session, never in localStorage.
    const stored = await readRecord('accounts', (value) => value);
    expect(stored?.value).toMatchObject({ active: accountId(home) });
    expect(JSON.stringify({ ...localStorage })).not.toContain('tok-home');
    expect(loadPrefs(accountId(home))).toMatchObject({ wifiQuality: 'low', volume: 0.3 });
    await until(() => titles().includes('Home Song'));

    // A sign-in adds a second account instead of replacing the first.
    getPlayer().playTracks([homeSong]);
    await adopt(family.server, family);
    await until(() => accountsStore.get().accounts.length === 2);
    await until(() => accountsStore.get().active === accountId(family));
    expect(accountsStore.get().accounts.find((a) => a.userId === 'u-sahil')?.token).toBe(
      'tok-home',
    );
    // The new account's own library, the song of the other one stopped, a fresh start for quality
    // and volume; the mode belongs to the browser and stays.
    await until(() => titles().includes('Family Song'));
    expect(titles()).not.toContain('Home Song');
    expect(getPlayer().snapshot.queue.items).toHaveLength(0);
    expect(settingsStore.get()).toMatchObject({ wifiQuality: 'lossless', mode: 'advanced' });
    expect(getPlayer().snapshot.volume).toBe(1);
    // The first account's queue is still saved, under its own user.
    expect(loadQueue('u-sahil', () => homeSong)?.queue.items.map((t) => t.id)).toEqual(['h1']);

    // Switching back shows its own library, quality and volume; the Undo returns.
    getPlayer().setVolume(0.8);
    updateSettings({ cellularQuality: 'low' });
    getPlayer().playTracks([familySong]);
    await until(() => ['playing', 'loading'].includes(getPlayer().snapshot.status));
    expect(await switchAccount(accountId(home))).toBe(true);
    expect(sessionStore.get().session?.userId).toBe('u-sahil');
    expect(sessionStore.get().adapter?.server.url).toBe('https://music.home:8096');
    await until(() => titles().includes('Home Song'));
    expect(titles()).not.toContain('Family Song');
    expect(settingsStore.get()).toMatchObject({ wifiQuality: 'low', cellularQuality: 'high' });
    expect(getPlayer().snapshot.volume).toBe(0.3);
    // Its saved queue is back, paused.
    await until(() => getPlayer().snapshot.queue.items[0]?.id === 'h1');
    expect(getPlayer().snapshot.status).not.toBe('playing');
    const toast = toastStore.get();
    expect(toast?.message).toBe('Now on Sahil (music.home). The song stopped.');
    expect(toast?.undo).toBeTypeOf('function');

    toast?.undo?.();
    await until(() => sessionStore.get().session?.userId === 'u-mom');
    await until(() => titles().includes('Family Song'));
    expect(settingsStore.get().cellularQuality).toBe('low');
    expect(getPlayer().snapshot.volume).toBe(0.8);
    // The Undo carries on with the song that was playing.
    await until(() => getPlayer().snapshot.queue.items[0]?.id === 'f1');
    expect(sessionStorage.getItem('renaissance.playing.u-mom')).toBe('1');
    await until(() => accountsStore.get().active === accountId(family));

    // Signing out another account keeps it to sign in again; Remove forgets it.
    await signOutOf(accountId(home));
    const sahil = accountsStore.get().accounts.find((a) => a.userId === 'u-sahil');
    expect(sahil).toBeDefined();
    expect(sahil?.token).toBeUndefined();
    expect(sessionStore.get().session?.userId).toBe('u-mom');
    expect(await switchAccount(accountId(home))).toBe(false);
    expect(localStorage.getItem('renaissance.queue.u-sahil')).toBeNull();

    await removeSavedAccount(accountId(home));
    expect(accountsStore.get().accounts.map((a) => a.userId)).toEqual(['u-mom']);
    expect(loadPrefs(accountId(home))).toEqual({});
    expect(toastStore.get()?.message).toBe('Removed Sahil on music.home from this browser');

    // The same server and user under a second address is a second entry; switching between the
    // two keeps the user's queue instead of saving the cleared player over it.
    const familyAtHome: Session = {
      ...family,
      server: {
        id: '192.168.1.9:8096',
        kind: 'jellyfin',
        name: '192.168.1.9',
        url: 'http://192.168.1.9:8096',
      },
      token: 'tok-lan',
    };
    await seedLibrary(familyAtHome, [familySong]);
    expect(getPlayer().snapshot.queue.items.map((t) => t.id)).toEqual(['f1']);
    await adopt(familyAtHome.server, familyAtHome);
    await until(() => accountsStore.get().accounts.length === 2);
    await until(() => getPlayer().snapshot.queue.items[0]?.id === 'f1');
    expect(loadQueue('u-mom', () => familySong)?.queue.items.map((t) => t.id)).toEqual(['f1']);
    // Removing one address keeps the queue the other still uses.
    expect(await switchAccount(accountId(family))).toBe(true);
    await removeSavedAccount(accountId(familyAtHome));
    expect(localStorage.getItem('renaissance.queue.u-mom')).not.toBeNull();
  });
});
