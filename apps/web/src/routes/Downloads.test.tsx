import { downloadAccount, downloadKey } from '@renaissance/core';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IndexedDbManifest, MANIFEST_DB, OpfsStorage } from '../lib/download-storage';
import { DOWNLOADS_HINT, downloadedStore, localUrls } from '../lib/downloaded';
import {
  download,
  downloadsStore,
  pauseDownload,
  resetDownloads,
  startDownloads,
  wipeDownloads,
} from '../lib/downloads';
import { setLanguage } from '../lib/i18n';
import { sessionStore } from '../lib/session';
import { updateSettings } from '../lib/settings';
import { signInFake, tracks } from '../test/fakes';
import { fakeDownloadServer, installOpfs } from '../test/opfs';
import type { FakeDirectory } from '../test/opfs';
import { renderApp } from '../test/render';

let opfs: ReturnType<typeof installOpfs>;
let server: ReturnType<typeof fakeDownloadServer>;

function deleteManifest(): Promise<void> {
  return new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(MANIFEST_DB);
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
}

beforeEach(async () => {
  await resetDownloads();
  await deleteManifest();
  opfs = installOpfs();
  server = fakeDownloadServer();
  vi.stubGlobal('fetch', server.fetch);
  void setLanguage('en');
});

afterEach(async () => {
  updateSettings({ mode: 'simple' });
  vi.restoreAllMocks();
  await resetDownloads();
  opfs.uninstall();
});

const albumTracks = tracks.filter((t) => t.albumId === 'al1');
const ACCOUNT = downloadAccount('demo', 'u1');

describe('downloads on the album page', () => {
  it('Download, then Downloaded; the rows are marked and play from the files', async () => {
    signInFake();
    renderApp('/album/al1');
    const user = userEvent.setup();
    await screen.findByRole('heading', { level: 1, name: 'Royalty Free' });
    await user.click(screen.getByRole('button', { name: 'Download' }));
    expect(await screen.findByText('Downloading Royalty Free')).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Downloaded' })).toHaveAttribute(
      'href',
      '/downloads',
    );
    const rows = screen.getAllByRole('listitem');
    for (const row of rows)
      expect(within(row).getByRole('img', { name: 'Downloaded' })).toBeVisible();
    // Each song is one file under downloads/, named by server and song.
    const files = opfs.root.downloads();
    expect([...files.keys()].sort()).toEqual(
      albumTracks.map((t) => downloadKey(ACCOUNT, t.id)).sort(),
    );
    expect(files.get(downloadKey(ACCOUNT, 't1'))).toHaveLength(64);
    expect(server.requests.map((r) => r.url)).toEqual([
      'http://demo.local/Items/t1/Download',
      'http://demo.local/Items/t2/Download',
    ]);
    await waitFor(() => expect(localUrls.get('t1')).toMatch(/^blob:/));
    expect(localStorage.getItem(DOWNLOADS_HINT)).toBe('1');
    // A song already downloaded offers no Download in its menu.
    await user.click(within(rows[0]!).getByRole('button', { name: /More options/ }));
    expect(screen.queryByRole('menuitem', { name: 'Download' })).not.toBeInTheDocument();
  });

  it('shows the progress while it downloads, pauses on a tap and resumes', async () => {
    signInFake();
    server.hold();
    renderApp('/album/al1');
    const user = userEvent.setup();
    await screen.findByRole('heading', { level: 1, name: 'Royalty Free' });
    await user.click(screen.getByRole('button', { name: 'Download' }));
    const pause = await screen.findByRole('button', {
      name: /^(Downloading 0%|Waiting to download), Pause download/,
    });
    await user.click(pause);
    await user.click(await screen.findByRole('button', { name: 'Resume download' }));
    server.release();
    expect(await screen.findByRole('link', { name: 'Downloaded' })).toBeInTheDocument();
  });

  it('a song the server refuses fails and offers Retry', async () => {
    signInFake();
    server.missing.add('t2');
    renderApp('/album/al1');
    const user = userEvent.setup();
    await screen.findByRole('heading', { level: 1, name: 'Royalty Free' });
    await user.click(screen.getByRole('button', { name: 'Download' }));
    const retry = await screen.findByRole('button', { name: 'Retry download' });
    server.missing.clear();
    await user.click(retry);
    expect(await screen.findByRole('link', { name: 'Downloaded' })).toBeInTheDocument();
  });

  it('the undo of a new download removes it and its files', async () => {
    signInFake();
    server.hold();
    renderApp('/album/al1');
    const user = userEvent.setup();
    await screen.findByRole('heading', { level: 1, name: 'Royalty Free' });
    await user.click(screen.getByRole('button', { name: 'Download' }));
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    server.release();
    expect(await screen.findByRole('button', { name: 'Download' })).toBeInTheDocument();
    await waitFor(() => expect(opfs.root.downloads().size).toBe(0));
  });

  it('a single song from its menu', async () => {
    signInFake();
    updateSettings({ mode: 'advanced' });
    renderApp('/library?section=tracks');
    const user = userEvent.setup();
    const row = (await screen.findByText('Sneaky Snitch')).closest('div.group') as HTMLElement;
    await user.click(within(row).getByRole('button', { name: /More options/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Download' }));
    expect(await screen.findByText('Downloading Sneaky Snitch')).toBeInTheDocument();
    await waitFor(() => expect(downloadedStore.get().has('t1')).toBe(true));
    expect(await within(row).findByRole('img', { name: 'Downloaded' })).toBeInTheDocument();
  });

  it('simple mode shows a big Download on the album page only', async () => {
    signInFake();
    renderApp('/album/al1');
    await screen.findByRole('heading', { level: 1, name: 'Royalty Free' });
    expect(screen.getByRole('button', { name: 'Download' }).className).toContain('text-title');
    cleanup();
    renderApp('/artist/a1');
    await screen.findAllByRole('heading', { level: 1 });
    expect(screen.queryByRole('button', { name: 'Download' })).not.toBeInTheDocument();
  });
});

describe('advanced mode', () => {
  it('Download on artist and playlist pages, Downloads in the sidebar and in Settings', async () => {
    signInFake();
    updateSettings({ mode: 'advanced' });
    renderApp('/artist/a1');
    const user = userEvent.setup();
    await screen.findAllByRole('heading', { level: 1 });
    await user.click(screen.getByRole('button', { name: 'Download' }));
    expect(await screen.findByRole('link', { name: 'Downloaded' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Downloads' })).toHaveAttribute('href', '/downloads');
    cleanup();
    renderApp('/playlist/p1');
    // A playlist is kept downloaded, following the server (F37).
    expect(await screen.findByRole('switch', { name: 'Keep downloaded' })).toBeInTheDocument();
    cleanup();
    renderApp('/settings');
    expect(await screen.findByRole('link', { name: 'Open downloads' })).toHaveAttribute(
      'href',
      '/downloads',
    );
  });

  it('simple mode leaves Download out of the song menu', async () => {
    signInFake();
    renderApp('/album/al1');
    const user = userEvent.setup();
    await screen.findByRole('heading', { level: 1, name: 'Royalty Free' });
    await user.click(screen.getAllByRole('button', { name: /More options/ })[0]!);
    expect(screen.getByRole('menuitem', { name: 'Play next' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Download' })).not.toBeInTheDocument();
  });
});

describe('the Downloads screen', () => {
  it('lists each download with its size, progress, pause, resume and remove, and the quota', async () => {
    signInFake();
    await download({ kind: 'album', id: 'al1', name: 'Royalty Free' }, albumTracks);
    await waitFor(() => expect(downloadsStore.get().groups[0]?.status).toBe('done'));
    server.hold();
    await download({ kind: 'track', id: 't3', name: 'Third' }, [tracks[2]!]);
    renderApp('/downloads');
    const user = userEvent.setup();
    expect(await screen.findByRole('heading', { level: 1, name: 'Downloads' })).toBeInTheDocument();
    expect(screen.getByText('Downloads use 128 B')).toBeInTheDocument();
    expect(await screen.findByText('5 MB of 1 GB used on this browser')).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Downloaded items' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    // Newest first: the song still downloading, with its bar.
    expect(within(items[0]!).getByText('Third')).toBeInTheDocument();
    expect(within(items[0]!).getByText('Song · 0 of 1 songs · 0 B')).toBeInTheDocument();
    expect(
      within(items[0]!).getByRole('progressbar', { name: 'Download of Third' }),
    ).toHaveAttribute('aria-valuenow', '0');
    expect(within(items[1]!).getByText('Album · 128 B')).toBeInTheDocument();
    expect(within(items[1]!).getByText('Downloaded')).toBeInTheDocument();
    expect(within(items[1]!).queryByRole('progressbar')).not.toBeInTheDocument();

    await user.click(within(items[0]!).getByRole('button', { name: 'Pause Third' }));
    expect(await within(items[0]!).findByText('Paused')).toBeInTheDocument();
    server.release();
    await user.click(within(items[0]!).getByRole('button', { name: 'Resume Third' }));
    await waitFor(() => expect(within(items[0]!).getByText('Downloaded')).toBeInTheDocument());

    await user.click(within(items[1]!).getByRole('button', { name: 'Remove Royalty Free' }));
    expect(await screen.findByText('Removed Royalty Free')).toBeInTheDocument();
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(1));
    expect([...opfs.root.downloads().keys()]).toEqual([downloadKey(ACCOUNT, 't3')]);
    expect(downloadedStore.get().has('t1')).toBe(false);
    // Undo asks for it again.
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(2));
  });

  it('a tab without the lock sends its requests to the downloading tab and waits for it', async () => {
    signInFake();
    // Another tab holds the downloads lock.
    const locks = {
      request: (
        _name: string,
        options: { ifAvailable?: boolean; signal?: AbortSignal },
        callback: (lock: null) => unknown,
      ) =>
        options.ifAvailable
          ? Promise.resolve(callback(null))
          : new Promise((_resolve, reject) =>
              options.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
            ),
    };
    Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });
    const other = new BroadcastChannel('renaissance-downloads');
    const received: { op: string }[] = [];
    let answer: string | null = null;
    other.onmessage = (
      event: MessageEvent<{ type: string; id: string; command: { op: string } }>,
    ) => {
      if (event.data.type !== 'command') return;
      received.push(event.data.command);
      other.postMessage({ type: 'reply', id: event.data.id, error: answer });
    };
    try {
      expect(await download({ kind: 'album', id: 'al1', name: 'Royalty Free' }, albumTracks)).toBe(
        true,
      );
      expect(received[0]).toMatchObject({
        op: 'add',
        request: { account: ACCOUNT, kind: 'album', id: 'al1' },
      });
      // This tab does not download.
      expect(server.requests).toHaveLength(0);
      answer = 'refused';
      await expect(pauseDownload('k')).rejects.toThrow('refused');
      expect(received[1]).toEqual({ op: 'pause', key: 'k' });
    } finally {
      other.close();
      await resetDownloads();
      Reflect.deleteProperty(navigator, 'locks');
    }
  });

  it("another person on the same server sees none of the first person's downloads", async () => {
    signInFake();
    await download({ kind: 'album', id: 'al1', name: 'Royalty Free' }, albumTracks);
    await waitFor(() => expect(downloadsStore.get().groups[0]?.status).toBe('done'));
    await waitFor(() => expect(downloadedStore.get().has('t1')).toBe(true));
    const { session } = sessionStore.get();
    act(() => {
      sessionStore.set({ ...sessionStore.get(), session: { ...session!, userId: 'u2' } });
    });
    expect(downloadsStore.get().groups).toEqual([]);
    expect(downloadedStore.get().size).toBe(0);
    expect(localUrls.size).toBe(0);
    act(() => {
      sessionStore.set({ ...sessionStore.get(), session: session! });
    });
    expect(downloadsStore.get().groups).toHaveLength(1);
    await waitFor(() => expect(downloadedStore.get().has('t1')).toBe(true));
  });

  it('Make persistent asks the browser and says what it answered', async () => {
    signInFake();
    renderApp('/downloads');
    const user = userEvent.setup();
    expect(await screen.findByText('Nothing downloaded yet')).toBeInTheDocument();
    expect(
      await screen.findByText('The browser may clear these files when space runs low.'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Make persistent' }));
    expect(navigator.storage.persist).toHaveBeenCalled();
    expect(await screen.findByText('Downloads will be kept')).toBeInTheDocument();
    expect(
      await screen.findByText('The browser keeps these files when space runs low.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Make persistent' })).not.toBeInTheDocument();
  });

  it('a refusal to persist is said too', async () => {
    signInFake();
    opfs.persistAnswer = false;
    renderApp('/downloads');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Make persistent' }));
    expect(await screen.findByText('The browser did not agree to keep them')).toBeInTheDocument();
  });

  it('a full disk shows the sentence and the song as failed', async () => {
    signInFake();
    const full = () => Promise.reject(new DOMException('full', 'QuotaExceededError'));
    const open = OpfsStorage.prototype.open;
    vi.spyOn(OpfsStorage.prototype, 'open').mockImplementation(async function (
      this: OpfsStorage,
      name: string,
      offset: number,
    ) {
      const writer = await open.call(this, name, offset);
      return { ...writer, write: full };
    });
    await download({ kind: 'track', id: 't1', name: 'Sneaky Snitch' }, [tracks[0]!]);
    renderApp('/downloads');
    expect(
      await screen.findByText('This browser has no room left. Remove some downloads, then retry.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Failed: No room left')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry Sneaky Snitch' })).toBeInTheDocument();
    expect(opfs.root.downloads().size).toBe(0);
  });

  it('says when the browser does not tell its quota', async () => {
    signInFake();
    opfs.estimate = { usage: 0, quota: 0 };
    renderApp('/downloads');
    expect(
      await screen.findByText('This browser does not say how much room it allows.'),
    ).toBeInTheDocument();
  });
});

describe('without OPFS', () => {
  it('says downloads need a newer browser and shows no Download button', async () => {
    opfs.uninstall();
    signInFake();
    renderApp('/downloads');
    expect(await screen.findByText('Downloads need a newer browser')).toBeInTheDocument();
    cleanup();
    updateSettings({ mode: 'advanced' });
    renderApp('/album/al1');
    await screen.findByRole('heading', { level: 1, name: 'Royalty Free' });
    expect(screen.queryByRole('button', { name: 'Download' })).not.toBeInTheDocument();
    cleanup();
    renderApp('/settings');
    expect(await screen.findByText('Downloads need a newer browser')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open downloads' })).not.toBeInTheDocument();
    expect(await download({ kind: 'album', id: 'al1', name: 'x' }, albumTracks)).toBe(false);
  });
});

describe('the Library filter', () => {
  it('Downloaded only keeps the downloaded songs and albums', async () => {
    signInFake();
    updateSettings({ mode: 'advanced' });
    act(() => downloadedStore.set(new Set(['t2'])));
    renderApp('/library?section=tracks');
    const user = userEvent.setup();
    expect(await screen.findByText('Sneaky Snitch')).toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: 'Downloaded only' });
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('Sneaky Snitch')).not.toBeInTheDocument();
    expect(screen.getByText('Carefree')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByText('Sneaky Snitch')).toBeInTheDocument();
  });

  it('on albums, only albums with a downloaded song', async () => {
    signInFake();
    updateSettings({ mode: 'advanced' });
    act(() => downloadedStore.set(new Set(['nothing'])));
    renderApp('/library?section=albums&view=list&downloaded=1');
    expect(await screen.findByText('Nothing matches these filters')).toBeInTheDocument();
  });
});

describe('the manager across reloads and sign-out', () => {
  it('a reload reads the manifest and the files back', async () => {
    signInFake();
    await download({ kind: 'album', id: 'al1', name: 'Royalty Free' }, albumTracks);
    await waitFor(() => expect(downloadsStore.get().done.size).toBe(2));
    await resetDownloads();
    expect(downloadedStore.get().size).toBe(0);
    await startDownloads();
    await waitFor(() => expect(downloadedStore.get()).toEqual(new Set(['t1', 't2'])));
    expect(server.requests).toHaveLength(2);
  });

  it("wipe removes the account's files, its manifest rows and the hint", async () => {
    signInFake();
    await download({ kind: 'album', id: 'al1', name: 'Royalty Free' }, albumTracks);
    await waitFor(() => expect(downloadsStore.get().done.size).toBe(2));
    await wipeDownloads('demo', 'u1');
    expect(opfs.root.downloads().size).toBe(0);
    expect(downloadedStore.get().size).toBe(0);
    expect(localUrls.size).toBe(0);
    expect(localStorage.getItem(DOWNLOADS_HINT)).toBeNull();
    const manifest = new IndexedDbManifest();
    expect((await manifest.load()).records).toEqual([]);
    await manifest.close();
  });
});

describe('OPFS storage', () => {
  it('writes, appends at an offset, truncates, lists and removes', async () => {
    const root = (await navigator.storage.getDirectory()) as unknown as FakeDirectory;
    const storage = new OpfsStorage(() => Promise.resolve(root as never));
    expect(await storage.size('a')).toBe(0);
    let writer = await storage.open('a', 0);
    await writer.write(Uint8Array.from([1, 2, 3, 4]));
    await writer.close();
    writer = await storage.open('a', 2);
    await writer.write(Uint8Array.from([9]));
    await writer.close();
    expect(root.downloads().get('a')).toEqual([1, 2, 9]);
    expect(await storage.size('a')).toBe(3);
    writer = await storage.open('a', 0);
    await writer.write(Uint8Array.from([7]));
    await writer.abort();
    expect(await storage.size('a')).toBe(3);
    expect(await storage.list()).toEqual(['a']);
    expect((await storage.file('a')).size).toBe(3);
    await storage.remove('a');
    await storage.remove('a');
    expect(await storage.list()).toEqual([]);
  });

  it('passes on errors other than a missing file', async () => {
    const storage = new OpfsStorage(() => Promise.reject(new Error('denied')));
    await expect(storage.size('a')).rejects.toThrow('denied');
    await expect(storage.remove('a')).rejects.toThrow('denied');
  });
});
