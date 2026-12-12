import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MANIFEST_DB } from '../lib/download-storage';
import { downloadedStore } from '../lib/downloaded';
import { download, downloadsStore, resetDownloads } from '../lib/downloads';
import { setLanguage } from '../lib/i18n';
import { offlineStore, setOfflineMode, startOffline } from '../lib/offline';
import { check, keepOffline, resetWatchForTests } from '../lib/offline-watch';
import { createAdapter } from '../lib/session';
import { updateSettings } from '../lib/settings';
import { session, signInFake, tracks } from '../test/fakes';
import { fakeDownloadServer, installOpfs } from '../test/opfs';
import { renderApp } from '../test/render';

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
  updateSettings({ mode: 'simple' });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await resetDownloads();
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
