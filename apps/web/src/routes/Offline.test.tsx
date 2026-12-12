import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Artwork } from '../components/Artwork';
import { downloadAccount } from '@renaissance/core';
import { catalogs } from '@renaissance/core/i18n';

import { MANIFEST_DB } from '../lib/download-storage';
import { downloadedStore } from '../lib/downloaded';
import { download, downloadsStore, resetDownloads } from '../lib/downloads';
import { catalogSource, i18n, setLanguage } from '../lib/i18n';
import { libraryStore } from '../lib/library';
import { offlineHint, offlineStore, setOfflineMode, startOffline } from '../lib/offline';
import { OFFLINE_SCREENS, check, keepOffline, resetWatchForTests } from '../lib/offline-watch';
import { forgetPlaylistSongs, rememberPlaylistSongs } from '../lib/playlist-songs';
import { SLOW_ANSWER_MS, createAdapter } from '../lib/session';
import { updateSettings } from '../lib/settings';
import { playlists, session, signInFake, tracks } from '../test/fakes';
import { fakeDownloadServer, installOpfs } from '../test/opfs';
import { renderApp, renderWithI18n } from '../test/render';

let opfs: ReturnType<typeof installOpfs>;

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
  void setLanguage('en');
});

afterEach(async () => {
  resetWatchForTests();
  vi.useRealTimers();
  act(() => {
    offlineStore.set({ manual: false, unreachable: false });
    offlineHint.set('');
  });
  updateSettings({ mode: 'simple' });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await resetDownloads();
  await forgetPlaylistSongs(downloadAccount(session.server.id, session.userId));
  opfs.uninstall();
});

describe('offline mode, turned on by the person', () => {
  it('Settings turns it on and keeps it; the line under the top bar turns it off', async () => {
    signInFake();
    renderApp('/settings');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('checkbox', { name: /Offline mode/ }));
    expect(localStorage.getItem('renaissance.offline')).toBe('1');
    expect(
      await screen.findByText('Offline mode is on. Only downloaded music plays.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Offline mode/ })).toBeChecked();
    // Going online again checks the server at once; this one answers.
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(null))),
    );
    await user.click(screen.getByRole('button', { name: 'Go online' }));
    await waitFor(() =>
      expect(screen.queryByText(/Only downloaded music plays/)).not.toBeInTheDocument(),
    );
    expect(localStorage.getItem('renaissance.offline')).toBeNull();
    expect(screen.getByRole('checkbox', { name: /Offline mode/ })).not.toBeChecked();
  });

  it('the library lists only downloaded songs, without the filter that would undo it', async () => {
    signInFake();
    updateSettings({ mode: 'advanced' });
    act(() => {
      downloadedStore.set(new Set(['t2']));
      setOfflineMode(true);
    });
    renderApp('/library?section=tracks');
    expect(await screen.findByText('Carefree')).toBeInTheDocument();
    expect(screen.queryByText('Sneaky Snitch')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Downloaded only' })).not.toBeInTheDocument();
  });

  it('on an album page a song that is not downloaded cannot be played; play starts the downloaded one', async () => {
    const { player } = signInFake();
    act(() => {
      downloadedStore.set(new Set(['t2']));
      setOfflineMode(true);
    });
    renderApp('/album/al1');
    expect(await screen.findByRole('button', { name: 'Play Sneaky Snitch' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Play Carefree' })).toBeEnabled();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Play Carefree' }));
    expect(player.snapshot.queue.items[player.snapshot.queue.index]?.id).toBe('t2');
  });

  it('Home shows a song that is not downloaded dimmed, and a tap on it does nothing', async () => {
    const { player } = signInFake();
    act(() => {
      downloadedStore.set(new Set(['t3']));
      setOfflineMode(true);
    });
    renderApp('/');
    const cards = await screen.findAllByRole('button', { name: 'Play Carefree' });
    for (const card of cards) expect(card).toBeDisabled();
    await userEvent.setup().click(cards[0]!);
    expect(player.snapshot.queue.items).toHaveLength(0);
  });

  it('the heart and Download are off, with the reason as their tooltip', async () => {
    signInFake();
    updateSettings({ mode: 'advanced' });
    act(() => setOfflineMode(true));
    renderApp('/album/al1');
    const download = await screen.findByRole('button', { name: 'Download' });
    expect(download).toBeDisabled();
    const hearts = screen.getAllByRole('button', { name: 'Add to favourites' });
    for (const heart of hearts) expect(heart).toBeDisabled();
    await waitFor(() => expect(download).toHaveAttribute('title', 'Not available offline'));
    expect(hearts[0]).toHaveAttribute('title', 'Not available offline');
  });

  it('art is only what this visit already showed: nothing is asked of the server', () => {
    signInFake();
    act(() => setOfflineMode(true));
    const { container } = renderWithI18n(<Artwork imageId="al1" label="Royalty Free" index={0} />);
    expect(container.querySelector('img')).toBeNull();
    act(() => setOfflineMode(false));
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    act(() => {
      img?.dispatchEvent(new Event('load'));
      setOfflineMode(true);
    });
    expect(container.querySelector('img')).not.toBeNull();
  });

  it('the Songs count shows from the library on this device while a start waits', async () => {
    signInFake();
    act(() => {
      downloadedStore.set(new Set(['t2']));
      setOfflineMode(true);
      libraryStore.set((s) => ({ ...s, sync: { ...s.sync, status: 'loading' } }));
    });
    renderApp('/library?section=tracks');
    expect(await screen.findByText('1 song')).toBeInTheDocument();
  });

  it("a song's menu has Add to playlist, the favourite and Download off, saying why", async () => {
    signInFake();
    updateSettings({ mode: 'advanced' });
    act(() => {
      offlineHint.set('Not available offline');
      setOfflineMode(true);
    });
    renderApp('/album/al1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'More options for Sneaky Snitch' }));
    for (const name of [/Add to playlist/, /Add to favourites/, /^Download/])
      expect(screen.getByRole('menuitem', { name })).toBeDisabled();
    expect(screen.getAllByText('Not available offline').length).toBeGreaterThan(0);
  });

  it('a song that is not here has Play next and Add to queue off; a downloaded one keeps them', async () => {
    const { player } = signInFake();
    act(() => {
      downloadedStore.set(new Set(['t2']));
      offlineHint.set('Not available offline');
      setOfflineMode(true);
    });
    renderApp('/album/al1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'More options for Sneaky Snitch' }));
    for (const name of [/Play next/, /Add to queue/])
      expect(screen.getByRole('menuitem', { name })).toBeDisabled();
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'More options for Carefree' }));
    expect(screen.getByRole('menuitem', { name: /Play next/ })).toBeEnabled();
    await user.keyboard('{Escape}');
    // The album's own Add to queue puts in only the songs that are here.
    await user.click(screen.getByRole('button', { name: /^More$/ }));
    await user.click(screen.getByRole('menuitem', { name: /Add to queue/ }));
    expect(player.snapshot.queue.items.map((t) => t.id)).toEqual(['t2']);
  });

  it("the album's own menu has Add to playlist off, saying why, and the queue items with nothing here", async () => {
    signInFake();
    act(() => {
      offlineHint.set('Not available offline');
      setOfflineMode(true);
    });
    renderApp('/album/al1');
    await userEvent.setup().click(await screen.findByRole('button', { name: /^More$/ }));
    expect(screen.getByRole('menuitem', { name: /Add to playlist/ })).toBeDisabled();
    expect(screen.getByRole('menuitem', { name: /Add to playlist/ })).toHaveTextContent(
      'Not available offline',
    );
    // Nothing of this album is downloaded: nothing could go in the queue either.
    for (const name of [/Play next/, /Add to queue/])
      expect(screen.getByRole('menuitem', { name })).toBeDisabled();
  });

  it('Refresh library and Rebuild library are off, and the line gives the last refresh itself', async () => {
    signInFake();
    updateSettings({ mode: 'advanced' });
    act(() => {
      offlineHint.set('Not available offline');
      setOfflineMode(true);
      // A start offline: the library from disk, its refresh not yet passed over.
      libraryStore.set((s) => ({ ...s, sync: { ...s.sync, status: 'loading' } }));
    });
    const { unmount } = renderApp('/library');
    const refresh = await screen.findByRole('button', { name: 'Refresh library' });
    expect(refresh).toBeDisabled();
    expect(refresh).toHaveAttribute('title', 'Not available offline');
    const when = new Date('2026-11-17T21:00:00.000Z').toLocaleString('en', {
      dateStyle: 'medium',
      timeStyle: 'short',
    });
    expect(screen.getByText(`Last refreshed ${when}`)).toBeInTheDocument();
    expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
    unmount();
    renderApp('/settings');
    expect(await screen.findByRole('button', { name: 'Rebuild library' })).toBeDisabled();
  });

  it('Home opens offline in English when its Gujarati strings are not on the device', async () => {
    signInFake();
    await setLanguage('gu');
    i18n.removeResourceBundle('gu', 'home');
    const load = catalogSource.load;
    catalogSource.load = () => Promise.reject(new TypeError('Failed to fetch'));
    try {
      act(() => setOfflineMode(true));
      // The suspended screen is retried once its strings settle (`act` waits for that).
      await act(async () => {
        renderApp('/');
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(
        await screen.findByRole('heading', { level: 1, name: /Good (morning|afternoon|evening)/ }),
      ).toBeInTheDocument();
      // Back online, the Gujarati strings are fetched and shown.
      catalogSource.load = load;
      vi.stubGlobal(
        'fetch',
        vi.fn(() => Promise.resolve(new Response(null))),
      );
      await act(async () => {
        setOfflineMode(false);
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(
        await screen.findByRole('heading', { level: 1, name: /શુભ (સવાર|બપોર|સાંજ)/ }),
      ).toBeInTheDocument();
    } finally {
      catalogSource.load = load;
      i18n.addResourceBundle('gu', 'home', catalogs.gu.home, true, true);
    }
  });

  it('every catalog, in every language, is kept for offline', async () => {
    const postMessage = vi.fn();
    vi.stubGlobal('navigator', {
      ...navigator,
      serviceWorker: { ready: Promise.resolve({ active: { postMessage } }) },
    });
    await keepOffline();
    const message = postMessage.mock.calls[0]?.[0] as { urls: string[] };
    for (const language of ['en', 'gu'])
      for (const ns of [
        'home',
        'library',
        'playlist',
        'album',
        'artist',
        'nowPlaying',
        'queue',
        'settings',
        'downloads',
        'tracks',
      ])
        expect(message.urls).toContain(`/i18n/${language}/${ns}.json`);
  });

  it('Search and Favourites, which work from the library on this device, are kept for offline', () => {
    expect(OFFLINE_SCREENS).toEqual(expect.arrayContaining(['search', 'favorites']));
  });

  it('still lets a person sign in, which carries no token', async () => {
    const fetch = vi.fn((_url: string) =>
      Promise.resolve(
        new Response(JSON.stringify({ User: { Id: 'u1', Name: 'Sahil' }, AccessToken: 't' }), {
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetch);
    setOfflineMode(true);
    await createAdapter(session.server).signIn({ userName: 'sahil', password: 'pw' });
    expect(fetch.mock.calls.map((c) => String(c[0]))).toContainEqual(
      expect.stringContaining('/Users/AuthenticateByName'),
    );
  });

  it('asks nothing of the server: requests fail before they leave', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response('{}')));
    vi.stubGlobal('fetch', fetch);
    setOfflineMode(true);
    const adapter = createAdapter(session.server);
    await expect(adapter.me(session)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('offline because the server does not answer', () => {
  it('a request with no answer checks the server; the line says so until it answers again', async () => {
    signInFake();
    const failing = vi.fn((_url: string) => Promise.reject(new TypeError('Failed to fetch')));
    vi.stubGlobal('fetch', failing);
    const adapter = createAdapter(session.server);
    renderApp('/');
    await expect(adapter.me(session)).rejects.toThrow();
    expect(
      await screen.findByText("Can't reach your server. Only downloaded music plays."),
    ).toBeInTheDocument();
    expect(offlineStore.get()).toEqual({ manual: false, unreachable: true });
    expect(failing.mock.calls.map((call) => String(call[0]))).toContain(
      'http://demo.local/System/Ping',
    );
    // The server is back: Try again finds it and the line goes.
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(null))),
    );
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(screen.queryByText(/Can't reach your server/)).not.toBeInTheDocument(),
    );
  });

  it('a request that times out, or a proxy saying the server is gone, checks the server too', async () => {
    signInFake();
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (url.endsWith('/System/Ping'))
          return Promise.resolve(new Response(null, { status: 502 }));
        if (url.includes('/Users/Me')) return Promise.resolve(new Response(null, { status: 502 }));
        const signal = init?.signal;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason as Error));
        });
      }),
    );
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() => AbortSignal.abort(new DOMException('t', 'TimeoutError')));
    const adapter = createAdapter(session.server);
    await expect(adapter.library(session).albums()).rejects.toThrow();
    await waitFor(() => expect(offlineStore.get().unreachable).toBe(true));
    timeout.mockRestore();
    resetWatchForTests();
    act(() => offlineStore.set({ manual: false, unreachable: false }));
    await expect(adapter.me(session)).rejects.toThrow();
    await waitFor(() => expect(offlineStore.get().unreachable).toBe(true));
  });

  it('a check started before the session was read runs once it is', async () => {
    const fetch = vi.fn((_url: string) => Promise.resolve(new Response('ok')));
    vi.stubGlobal('fetch', fetch);
    act(() => offlineStore.set({ manual: false, unreachable: true }));
    await check();
    expect(fetch).not.toHaveBeenCalled();
    act(() => {
      signInFake();
    });
    await waitFor(() => expect(offlineStore.get().unreachable).toBe(false));
    expect(fetch.mock.calls.map((c) => String(c[0]))).toEqual(['http://demo.local/System/Ping']);
  });

  it('any answer from the server ends it', async () => {
    signInFake();
    act(() => offlineStore.set({ manual: false, unreachable: true }));
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('{}', { status: 500 }))),
    );
    const adapter = createAdapter(session.server);
    await expect(adapter.me(session)).rejects.toThrow();
    expect(offlineStore.get().unreachable).toBe(false);
  });

  it('a server that takes the request and never answers is checked without waiting for its timeout', async () => {
    signInFake();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fetch = vi.fn((url: string | URL) =>
      String(url).endsWith('/System/Ping')
        ? Promise.reject(new DOMException('no answer', 'TimeoutError'))
        : new Promise<Response>(() => undefined),
    );
    vi.stubGlobal('fetch', fetch);
    const adapter = createAdapter(session.server);
    void adapter.me(session).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_MS - 1);
    expect(fetch.mock.calls.map((c) => String(c[0]))).not.toContain(
      'http://demo.local/System/Ping',
    );
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await waitFor(() => expect(offlineStore.get().unreachable).toBe(true));
    expect(fetch.mock.calls.map((c) => String(c[0]))).toContain('http://demo.local/System/Ping');
  });

  it('a busy server that answers while its check waits is not called unreachable', async () => {
    signInFake();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let answerMe: (r: Response) => void = () => undefined;
    let failPing: (e: Error) => void = () => undefined;
    const fetch = vi.fn((url: string | URL) =>
      String(url).endsWith('/System/Ping')
        ? new Promise<Response>((_resolve, reject) => (failPing = reject))
        : new Promise<Response>((resolve) => (answerMe = resolve)),
    );
    vi.stubGlobal('fetch', fetch);
    const me = createAdapter(session.server)
      .me(session)
      .catch(() => undefined);
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_MS);
    vi.useRealTimers();
    await waitFor(() =>
      expect(fetch.mock.calls.map((c) => String(c[0]))).toContain('http://demo.local/System/Ping'),
    );
    answerMe(new Response(JSON.stringify({ Id: 'u1', Name: 'Sahil' })));
    await me;
    failPing(new DOMException('no answer', 'TimeoutError'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(offlineStore.get().unreachable).toBe(false);
  });

  it('the browser going offline is offline at once', () => {
    startOffline();
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    expect(offlineStore.get().unreachable).toBe(true);
  });
});

describe('a downloaded playlist without the server', () => {
  it('lists its downloaded songs when the server cannot list it', async () => {
    const server = fakeDownloadServer();
    vi.stubGlobal('fetch', server.fetch);
    const { adapter } = signInFake();
    const drive = tracks.filter((t) => t.id === 't3');
    await download({ kind: 'playlist', id: 'p1', name: 'Drive' }, drive);
    await waitFor(() => expect(downloadsStore.get().done.size).toBe(1));
    const library = adapter.library.bind(adapter);
    adapter.library = (s) => ({
      ...library(s),
      playlistTracks: () => Promise.reject(new TypeError('Failed to fetch')),
    });
    act(() => setOfflineMode(true));
    renderApp('/playlist/p1');
    expect(await screen.findByRole('button', { name: 'Play Fluffing a Duck' })).toBeEnabled();
    // These rows are not the server's entries: nothing that changes the playlist is offered.
    expect(screen.queryByRole('img', { name: 'Drag to reorder' })).not.toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByRole('menuitem', { name: 'Delete playlist' })).toBeDisabled();
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeDisabled();
  });
});

describe('a playlist with some of its songs downloaded', () => {
  it('offline lists the songs kept for it: the downloaded one plays, the other is dimmed', async () => {
    const server = fakeDownloadServer();
    vi.stubGlobal('fetch', server.fetch);
    const { adapter, player } = signInFake();
    await download({ kind: 'album', id: 'al1', name: 'Royalty Free' }, [tracks[1]!]);
    await waitFor(() => expect(downloadsStore.get().done.size).toBe(1));
    const library = adapter.library.bind(adapter);
    let listing: Promise<unknown> = Promise.resolve([
      { ...tracks[0], entryId: 'e1' },
      { ...tracks[1], entryId: 'e2' },
    ]);
    adapter.library = (s) => ({ ...library(s), playlistTracks: () => listing as never });
    // Opened once online: the page keeps which songs the playlist holds.
    const online = renderApp('/playlist/p1');
    expect(await screen.findByRole('button', { name: 'Play Sneaky Snitch' })).toBeEnabled();
    online.unmount();
    listing = Promise.reject(new TypeError('Failed to fetch'));
    listing.catch(() => undefined);
    act(() => setOfflineMode(true));
    renderApp('/playlist/p1');
    expect(await screen.findByRole('button', { name: 'Play Carefree' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Play Sneaky Snitch' })).toBeDisabled();
    expect(screen.queryByText('This playlist is empty')).not.toBeInTheDocument();
    await userEvent
      .setup()
      .click(within(screen.getByRole('main')).getByRole('button', { name: 'Play' }));
    expect(player.snapshot.queue.items.map((t) => t.id)).toContain('t2');
  });

  it("a kept list that lacks songs of the playlist's own download still shows them", async () => {
    const server = fakeDownloadServer();
    vi.stubGlobal('fetch', server.fetch);
    const { adapter } = signInFake();
    await download({ kind: 'playlist', id: 'p1', name: 'Drive' }, [tracks[2]!]);
    await waitFor(() => expect(downloadsStore.get().done.size).toBe(1));
    await rememberPlaylistSongs(downloadAccount(session.server.id, session.userId), playlists[0]!, [
      't1',
    ]);
    const library = adapter.library.bind(adapter);
    adapter.library = (s) => ({
      ...library(s),
      playlistTracks: () => Promise.reject(new TypeError('Failed to fetch')),
    });
    act(() => setOfflineMode(true));
    renderApp('/playlist/p1');
    expect(await screen.findByRole('button', { name: 'Play Sneaky Snitch' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Play Fluffing a Duck' })).toBeEnabled();
  });

  it('offline with nothing kept for it, says none of its songs are here instead of "empty"', async () => {
    const { adapter } = signInFake();
    const library = adapter.library.bind(adapter);
    adapter.library = (s) => ({
      ...library(s),
      playlistTracks: () => Promise.reject(new TypeError('Failed to fetch')),
    });
    act(() => setOfflineMode(true));
    renderApp('/playlist/p1');
    expect(
      await screen.findByText("None of this playlist's songs are on this device"),
    ).toBeInTheDocument();
    expect(within(screen.getByRole('main')).getByRole('button', { name: 'Play' })).toBeDisabled();
  });
});

describe('keeping the offline screens on the device', () => {
  it('loads them, then hands the service worker the page and every file this page loaded', async () => {
    const postMessage = vi.fn();
    vi.stubGlobal('navigator', {
      ...navigator,
      serviceWorker: { ready: Promise.resolve({ active: { postMessage } }) },
    });
    const script = document.createElement('script');
    script.src = '/assets/index-abc123.js';
    const style = document.createElement('link');
    style.href = 'http://elsewhere.test/assets/x.css';
    document.head.append(script, style);
    try {
      await keepOffline();
    } finally {
      script.remove();
      style.remove();
    }
    expect(postMessage).toHaveBeenCalledTimes(1);
    const message = postMessage.mock.calls[0]?.[0] as { type: string; urls: string[] };
    expect(message.type).toBe('keep');
    expect(message.urls[0]).toBe('/');
    expect(message.urls).toContain('/assets/index-abc123.js');
    expect(message.urls.some((url) => url.includes('elsewhere'))).toBe(false);
  });
});
