import { ServerError, downloadAccount, downloadKey } from '@renaissance/core';
import type { PlaylistEntry, Session } from '@renaissance/core';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MANIFEST_DB } from '../lib/download-storage';
import { download, downloadsStore, resetDownloads } from '../lib/downloads';
import { setLanguage } from '../lib/i18n';
import { resetKeepSynced } from '../lib/keep-synced';
import { libraryStore } from '../lib/library';
import { updateSettings } from '../lib/settings';
import { playlists, signInFake, tracks } from '../test/fakes';
import { fakeDownloadServer, installOpfs } from '../test/opfs';
import { renderApp } from '../test/render';

let opfs: ReturnType<typeof installOpfs>;
let server: ReturnType<typeof fakeDownloadServer>;
const ACCOUNT = downloadAccount('demo', 'u1');
const file = (id: string) => downloadKey(ACCOUNT, id);

function deleteManifest(): Promise<void> {
  return new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(MANIFEST_DB);
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
}

beforeEach(async () => {
  await resetDownloads();
  resetKeepSynced();
  await deleteManifest();
  opfs = installOpfs();
  server = fakeDownloadServer();
  vi.stubGlobal('fetch', server.fetch);
  void setLanguage('en');
  updateSettings({ mode: 'advanced' });
});

afterEach(async () => {
  updateSettings({ mode: 'simple', downloadWifiOnly: false, network: 'auto' });
  vi.restoreAllMocks();
  await resetDownloads();
  opfs.uninstall();
});

/** Signed in, with the server's playlist p1 ("Drive") listing `entries` (t3 to start). */
function signIn() {
  const fake = signInFake();
  const state = {
    entries: [{ ...tracks[2]!, entryId: 'e3' }] as PlaylistEntry[],
    deleted: false,
  };
  const library = fake.adapter.library.bind(fake.adapter);
  let calls = 0;
  syncs = () => calls;
  vi.spyOn(fake.adapter, 'library').mockImplementation((session: Session) => ({
    ...library(session),
    playlistTracks: () =>
      ++calls && state.deleted
        ? Promise.reject(new ServerError(404, '/Playlists/p1/Items'))
        : Promise.resolve(state.entries),
  }));
  return { ...fake, state };
}

/** A library sync runs and finishes; `gone` leaves the playlist out of the server's list. */
function librarySync({ gone = false } = {}) {
  act(() => {
    libraryStore.set((s) => ({ ...s, sync: { ...s.sync, status: 'syncing' } }));
    libraryStore.set((s) => ({
      ...s,
      snapshot: gone ? { ...s.snapshot, playlists: [] } : s.snapshot,
      sync: { ...s.sync, status: 'idle' },
    }));
  });
}

/** How many times the server was asked for the playlist's songs. */
let syncs = () => 0;

const entry = (id: string) => ({ ...tracks.find((t) => t.id === id)!, entryId: `e-${id}` });

describe('Keep downloaded on a playlist (F37)', () => {
  it('is off with a sentence saying what it does; on, the songs download and it says Synced', async () => {
    signIn();
    renderApp('/playlist/p1');
    const user = userEvent.setup();
    const toggle = await screen.findByRole('switch', { name: 'Keep downloaded' });
    expect(toggle).not.toBeChecked();
    expect(screen.getByText(/Songs added to this playlist on the server download/)).toBeVisible();
    await user.click(toggle);
    expect(await screen.findByText('Keeping Drive downloaded')).toBeInTheDocument();
    expect(await screen.findByText('Synced')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Keep downloaded' })).toBeChecked();
    expect([...opfs.root.downloads().keys()]).toEqual([file('t3')]);
  });

  it('follows the server at a library sync: songs added download, songs taken out go, the order follows', async () => {
    const { state } = signIn();
    renderApp('/playlist/p1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'Keep downloaded' }));
    await screen.findByText('Synced');
    state.entries = [entry('t4'), entry('t1')];
    librarySync();
    await waitFor(() =>
      expect([...opfs.root.downloads().keys()].sort()).toEqual([file('t1'), file('t4')].sort()),
    );
    expect(downloadsStore.get().groups[0]?.group.trackIds).toEqual(['t4', 't1']);
    state.entries = [entry('t1'), entry('t4')];
    librarySync();
    await waitFor(() =>
      expect(downloadsStore.get().groups[0]?.group.trackIds).toEqual(['t1', 't4']),
    );
    expect(await screen.findByText('Synced')).toBeInTheDocument();
  });

  it('a song taken out stays on the device while an album or a download by hand holds it', async () => {
    const { state } = signIn();
    state.entries = [entry('t1'), entry('t3')];
    renderApp('/playlist/p1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'Keep downloaded' }));
    await screen.findByText('Synced');
    await act(() =>
      download({ kind: 'album', id: 'al1', name: 'Royalty Free' }, [tracks[0]!, tracks[1]!]),
    );
    await act(() => download({ kind: 'track', id: 't3', name: 'Fluffing a Duck' }, [tracks[2]!]));
    await waitFor(() => expect(opfs.root.downloads().size).toBe(3));
    state.entries = [];
    librarySync();
    await waitFor(() =>
      expect(downloadsStore.get().groups.find((g) => g.group.kind === 'playlist')?.total).toBe(0),
    );
    expect([...opfs.root.downloads().keys()].sort()).toEqual(
      [file('t1'), file('t2'), file('t3')].sort(),
    );
  });

  it('a playlist deleted on the server turns it off with a notice, and its songs go', async () => {
    const { state } = signIn();
    renderApp('/playlist/p1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'Keep downloaded' }));
    await screen.findByText('Synced');
    // Missing from the library's list, but the server still has it (made during the sync): kept.
    librarySync({ gone: true });
    await waitFor(() => expect(syncs()).toBeGreaterThan(0));
    expect(downloadsStore.get().groups).toHaveLength(1);
    state.deleted = true;
    librarySync({ gone: true });
    expect(
      await screen.findByText('Drive was deleted on the server. Its downloads were removed.'),
    ).toBeInTheDocument();
    await waitFor(() => expect(downloadsStore.get().groups).toEqual([]));
    expect(opfs.root.downloads().size).toBe(0);
  });

  it('waits for Wi-Fi, saying how many songs are left', async () => {
    signIn();
    updateSettings({ downloadWifiOnly: true, network: 'cellular' });
    renderApp('/playlist/p1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'Keep downloaded' }));
    expect(await screen.findByText('1 song waiting for Wi-Fi')).toBeInTheDocument();
    expect(opfs.root.downloads().size).toBe(0);
    act(() => updateSettings({ network: 'wifi' }));
    expect(await screen.findByText('Synced')).toBeInTheDocument();
  });

  it('a sign-out during a library sync is no finished sync: nothing is removed', async () => {
    const { state } = signIn();
    renderApp('/playlist/p1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'Keep downloaded' }));
    await screen.findByText('Synced');
    state.deleted = true;
    act(() => {
      libraryStore.set((s) => ({ ...s, sync: { ...s.sync, status: 'syncing' } }));
      // What stopLibrary leaves.
      libraryStore.set((s) => ({
        ...s,
        snapshot: { ...s.snapshot, playlists: [], syncedAt: null },
        ready: false,
        sync: { ...s.sync, status: 'idle', mode: null },
      }));
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(downloadsStore.get().groups).toHaveLength(1);
    expect(opfs.root.downloads().size).toBe(1);
  });

  it('Undo of turning it on removes the download; Pause shows while songs are left', async () => {
    signIn();
    server.hold();
    renderApp('/playlist/p1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'Keep downloaded' }));
    await user.click(await screen.findByRole('button', { name: 'Pause' }));
    expect(await screen.findByText('Paused, 1 song to download')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    server.release();
    await waitFor(() => expect(downloadsStore.get().groups).toEqual([]));
    expect(screen.getByRole('switch', { name: 'Keep downloaded' })).not.toBeChecked();
  });

  it('off removes the download, and Undo keeps it again', async () => {
    signIn();
    renderApp('/playlist/p1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'Keep downloaded' }));
    await screen.findByText('Synced');
    await user.click(screen.getByRole('switch', { name: 'Keep downloaded' }));
    expect(await screen.findByText('Drive is no longer kept downloaded')).toBeInTheDocument();
    await waitFor(() => expect(opfs.root.downloads().size).toBe(0));
    expect(screen.getByRole('switch', { name: 'Keep downloaded' })).not.toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(opfs.root.downloads().size).toBe(1));
    expect(await screen.findByRole('switch', { name: 'Keep downloaded' })).toBeChecked();
  });

  it('simple mode leaves it out', async () => {
    signIn();
    updateSettings({ mode: 'simple' });
    renderApp('/playlist/p1');
    await screen.findByRole('heading', { level: 1, name: 'Drive' });
    expect(screen.queryByRole('switch', { name: 'Keep downloaded' })).not.toBeInTheDocument();
  });
});

describe('kept playlists in Settings > Downloads (F37)', () => {
  it('lists each kept playlist with its size and status; albums are not listed', async () => {
    signIn();
    await act(() =>
      download({ kind: 'playlist', id: 'p1', name: playlists[0]!.name }, [tracks[2]!]),
    );
    await act(() =>
      download({ kind: 'album', id: 'al1', name: 'Royalty Free' }, [tracks[0]!, tracks[1]!]),
    );
    await waitFor(() => expect(opfs.root.downloads().size).toBe(3));
    renderApp('/settings');
    const list = await screen.findByTestId('kept-playlists');
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(1);
    expect(within(rows[0]!).getByRole('link', { name: 'Drive' })).toHaveAttribute(
      'href',
      '/playlist/p1',
    );
    expect(rows[0]).toHaveTextContent('64 B on this device · Synced');
    expect(screen.getByRole('heading', { name: 'Kept playlists' })).toBeVisible();
  });
});
