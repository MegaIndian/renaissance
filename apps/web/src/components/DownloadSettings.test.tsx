import { downloadAccount, downloadKey } from '@renaissance/core';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MANIFEST_DB } from '../lib/download-storage';
import { downloadedStore } from '../lib/downloaded';
import {
  download,
  downloadsStore,
  resetDownloads,
  startDownloads,
  wifiOnlyState,
  wifiOnlyStore,
} from '../lib/downloads';
import { setLanguage } from '../lib/i18n';
import { offlineStore } from '../lib/offline';
import { sessionStore } from '../lib/session';
import { settingsStore, updateSettings } from '../lib/settings';
import { signInFake, tracks } from '../test/fakes';
import { fakeDownloadServer, installOpfs } from '../test/opfs';
import { renderApp } from '../test/render';

let opfs: ReturnType<typeof installOpfs>;
let server: ReturnType<typeof fakeDownloadServer>;

/** `navigator.connection` as Chrome on Android has it: a type, and `change` when it changes. */
class FakeConnection extends EventTarget {
  constructor(public type: string | undefined) {
    super();
  }
  set(type: string | undefined) {
    this.type = type;
    this.dispatchEvent(new Event('change'));
  }
}

function deleteManifest(): Promise<void> {
  return new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(MANIFEST_DB);
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
}

let connection: FakeConnection | null = null;

function installConnection(type: string | undefined): FakeConnection {
  connection = new FakeConnection(type);
  Object.defineProperty(navigator, 'connection', { value: connection, configurable: true });
  return connection;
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
  updateSettings({ downloadQuality: 'streaming', downloadWifiOnly: false, network: 'auto' });
  vi.restoreAllMocks();
  await resetDownloads();
  opfs.uninstall();
  Reflect.deleteProperty(navigator, 'connection');
  connection = null;
  offlineStore.set({ manual: false, unreachable: false });
});

const albumTracks = tracks.filter((t) => t.albumId === 'al1');
const ACCOUNT = downloadAccount('demo', 'u1');

async function downloadAlbum() {
  await download({ kind: 'album', id: 'al1', name: 'Royalty Free' }, albumTracks);
  await waitFor(() => expect(downloadsStore.get().groups[0]?.status).toBe('done'));
}

function downloadsSection() {
  return screen.getByRole('region', { name: 'Downloads' });
}

describe('download quality', () => {
  it('applies to new downloads: a cap asks for a transcode at that bitrate', async () => {
    signInFake();
    renderApp('/settings');
    const user = userEvent.setup();
    const select = await screen.findByRole('combobox', { name: 'Download quality' });
    expect(select).toHaveValue('streaming');
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual([
      'Same as Wi-Fi streaming',
      'Original file',
      'High (320 kbps)',
      'Medium (192 kbps)',
      'Low (128 kbps)',
    ]);
    await user.selectOptions(select, 'low');
    expect(settingsStore.get().downloadQuality).toBe('low');
    await download({ kind: 'track', id: 't1', name: 'Sneaky Snitch' }, [tracks[0]!]);
    await waitFor(() => expect(downloadsStore.get().done.size).toBe(1));
    expect(server.requests.map((r) => r.url)).toEqual(['http://demo.local/Audio/t1/universal']);
    expect(downloadsStore.get().done.get(downloadKey(ACCOUNT, 't1'))?.file?.bitrate).toBe(128_000);
  });

  it('a change offers to download the songs kept at another quality again', async () => {
    signInFake();
    await downloadAlbum();
    renderApp('/settings');
    const user = userEvent.setup();
    const select = await screen.findByRole('combobox', { name: 'Download quality' });
    expect(screen.queryByTestId('download-outdated')).not.toBeInTheDocument();
    await user.selectOptions(select, 'medium');
    expect(await screen.findByText('2 downloaded songs are at another quality.')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Download again' }));
    const dialog = screen.getByRole('dialog', { name: 'Download 2 songs again?' });
    expect(dialog).toHaveAccessibleDescription(
      /keeps its current file until its new download starts/,
    );
    await user.click(within(dialog).getByRole('button', { name: 'Download again' }));
    expect(await screen.findByText('2 songs will download again')).toBeInTheDocument();
    await waitFor(() => expect(downloadsStore.get().done.size).toBe(2));
    await waitFor(() => expect(screen.queryByTestId('download-outdated')).not.toBeInTheDocument());
    expect(server.requests.slice(2).map((r) => [r.url, r.range])).toEqual([
      ['http://demo.local/Audio/t1/universal', null],
      ['http://demo.local/Audio/t2/universal', null],
    ]);
    for (const record of downloadsStore.get().done.values()) {
      expect(record.file?.bitrate).toBe(192_000);
    }
    // Back to the original: the offer is there again, and Cancel leaves the files.
    await user.selectOptions(select, 'original');
    await user.click(await screen.findByRole('button', { name: 'Download again' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(server.requests).toHaveLength(4);
  });
});

describe('Wi-Fi only', () => {
  it('waits on mobile data, starts on Wi-Fi and stops again when it turns to mobile data', async () => {
    signInFake();
    const conn = installConnection('cellular');
    updateSettings({ downloadWifiOnly: true });
    renderApp('/downloads');
    await download({ kind: 'album', id: 'al1', name: 'Royalty Free' }, albumTracks);
    // The screen settles once its chunk and the manager are in.
    await waitFor(() =>
      expect(screen.getByText(/Downloads are waiting for Wi-Fi\. They start when/)).toBeVisible(),
    );
    expect(server.requests).toEqual([]);
    expect(downloadsStore.get().groups[0]?.status).toBe('queued');

    server.hold();
    conn.set('wifi');
    await waitFor(() => expect(server.requests).toHaveLength(2));
    expect(screen.queryByText(/waiting for Wi-Fi/)).not.toBeInTheDocument();
    conn.set('cellular');
    expect(wifiOnlyStore.get().allowed).toBe(false);
    server.release();
    await waitFor(() => expect(downloadsStore.get().groups[0]?.status).toBe('queued'));
    expect(downloadsStore.get().done.size).toBe(0);
    expect(server.requests).toHaveLength(2);

    conn.set('wifi');
    await waitFor(() => expect(downloadsStore.get().groups[0]?.status).toBe('done'));
  });

  it('turning it off lets the waiting songs start', async () => {
    signInFake();
    installConnection('cellular');
    updateSettings({ downloadWifiOnly: true });
    await download({ kind: 'track', id: 't1', name: 'Sneaky Snitch' }, [tracks[0]!]);
    renderApp('/settings');
    const user = userEvent.setup();
    const toggle = await screen.findByRole('checkbox', { name: /Download on Wi-Fi only/ });
    expect(toggle).toBeChecked();
    expect(screen.getByText('This browser reports mobile data right now.')).toBeInTheDocument();
    expect(screen.getByText('Downloads are waiting for Wi-Fi.')).toBeInTheDocument();
    expect(server.requests).toEqual([]);
    await user.click(toggle);
    await waitFor(() => expect(downloadedStore.get().has('t1')).toBe(true));
  });

  it('says when the browser cannot tell; a computer counts as Wi-Fi, a phone waits', async () => {
    signInFake();
    updateSettings({ downloadWifiOnly: true });
    renderApp('/settings');
    expect(
      await screen.findByText(/This browser can't tell Wi-Fi from mobile data\./),
    ).toBeInTheDocument();
    // jsdom has a fine pointer: a computer.
    expect(wifiOnlyStore.get().allowed).toBe(true);
    expect(screen.queryByText('Downloads are waiting for Wi-Fi.')).not.toBeInTheDocument();
    // A phone without a connection type: the network is unknown, so a download waits ...
    const matchMedia = window.matchMedia;
    window.matchMedia = (query: string) =>
      ({ ...matchMedia(query), matches: query.includes('coarse') }) as MediaQueryList;
    try {
      window.dispatchEvent(new Event('online'));
      expect(wifiOnlyStore.get().allowed).toBe(false);
      expect(await screen.findByText('Downloads are waiting for Wi-Fi.')).toBeInTheDocument();
      // ... unless the person set the network to be treated as Wi-Fi.
      updateSettings({ network: 'wifi' });
      expect(wifiOnlyStore.get().allowed).toBe(true);
    } finally {
      window.matchMedia = matchMedia;
    }
  });

  it('reads the connection the browser reports, and a slow Wi-Fi is still Wi-Fi', () => {
    const on = { ...settingsStore.get(), downloadWifiOnly: true };
    expect(wifiOnlyState(on)).toEqual({ allowed: true, network: 'wifi', from: 'device' });
    installConnection('ethernet');
    expect(wifiOnlyState(on)).toEqual({ allowed: true, network: 'wifi', from: 'browser' });
    installConnection('cellular');
    expect(wifiOnlyState(on)).toEqual({ allowed: false, network: 'cellular', from: 'browser' });
    expect(wifiOnlyState({ ...on, network: 'wifi' })).toMatchObject({
      allowed: true,
      from: 'setting',
    });
    installConnection('none');
    expect(wifiOnlyState(on)).toMatchObject({ allowed: false, network: 'offline' });
    // Desktop Chrome: no type, and a congested Wi-Fi reports a slow effective type.
    const conn = installConnection(undefined);
    Object.assign(conn, { effectiveType: '3g' });
    expect(wifiOnlyState(on)).toEqual({ allowed: true, network: 'wifi', from: 'device' });
    expect(wifiOnlyState({ ...on, downloadWifiOnly: false, network: 'cellular' }).allowed).toBe(
      true,
    );
  });

  it('says what the Network setting decides, and says nothing of Wi-Fi when there is no network', async () => {
    signInFake();
    updateSettings({ downloadWifiOnly: true, network: 'cellular' });
    renderApp('/settings');
    expect(
      await screen.findByText('Network is set to Treat as mobile data above, so downloads wait.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Downloads are waiting for Wi-Fi.')).toBeInTheDocument();
    updateSettings({ network: 'auto' });
    installConnection('none');
    window.dispatchEvent(new Event('offline'));
    expect(await screen.findByText('This browser has no network right now.')).toBeInTheDocument();
    expect(screen.queryByText('Downloads are waiting for Wi-Fi.')).not.toBeInTheDocument();
  });

  it("follows another tab's change to the settings", async () => {
    await startDownloads();
    const value = JSON.stringify({
      ...settingsStore.get(),
      downloadWifiOnly: true,
      downloadQuality: 'low',
      theme: 'dark',
    });
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'renaissance.settings', newValue: value }),
    );
    expect(settingsStore.get()).toMatchObject({
      downloadWifiOnly: true,
      downloadQuality: 'low',
      theme: 'system',
    });
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'renaissance.settings', newValue: '{' }),
    );
    expect(settingsStore.get().downloadWifiOnly).toBe(true);
  });
});

describe('storage and Clear all', () => {
  it("shows this account's downloads, other people's and the browser's quota", async () => {
    signInFake();
    await downloadAlbum();
    // Another person on the same server downloads a song in this browser.
    const { session } = sessionStore.get();
    sessionStore.set({ ...sessionStore.get(), session: { ...session!, userId: 'u2' } });
    await download({ kind: 'track', id: 't3', name: 'Third' }, [tracks[2]!]);
    await waitFor(() => expect(downloadsStore.get().done.size).toBe(1));
    sessionStore.set({ ...sessionStore.get(), session: session! });
    renderApp('/settings');
    const storage = await screen.findByTestId('download-storage');
    expect(within(storage).getByText('Your downloads: 128 B (2 songs)')).toBeInTheDocument();
    expect(
      within(storage).getByText("Other people's downloads on this browser: 64 B"),
    ).toBeInTheDocument();
    expect(await within(storage).findByText('5 MB of 1 GB used on this browser')).toBeVisible();
  });

  it("clears this account's downloads after a confirm, leaves others', and Undo queues them again", async () => {
    signInFake();
    await downloadAlbum();
    const { session } = sessionStore.get();
    sessionStore.set({ ...sessionStore.get(), session: { ...session!, userId: 'u2' } });
    await download({ kind: 'track', id: 't3', name: 'Third' }, [tracks[2]!]);
    await waitFor(() => expect(downloadsStore.get().done.size).toBe(1));
    sessionStore.set({ ...sessionStore.get(), session: session! });
    renderApp('/settings');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Clear all downloads' }));
    const dialog = screen.getByRole('dialog', { name: 'Clear all your downloads?' });
    expect(dialog).toHaveAccessibleDescription(
      "2 songs, downloaded or waiting to download (128 B on this browser), are deleted now. Other people's downloads stay. Undo puts your downloads back in the queue to download again from the server.",
    );
    await user.click(within(dialog).getByRole('button', { name: 'Clear all' }));
    expect(await screen.findByText('Your downloads were cleared')).toBeInTheDocument();
    await waitFor(() => expect(downloadsStore.get().groups).toEqual([]));
    expect([...opfs.root.downloads().keys()]).toEqual([
      downloadKey(downloadAccount('demo', 'u2'), 't3'),
    ]);
    expect(within(downloadsSection()).getByText('Your downloads: 0 B (0 songs)')).toBeVisible();
    expect(
      within(downloadsSection()).queryByRole('button', { name: 'Clear all downloads' }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(downloadsStore.get().groups[0]?.status).toBe('done'));
    expect(downloadsStore.get().groups[0]?.group.name).toBe('Royalty Free');
    expect(opfs.root.downloads().size).toBe(3);
  });

  it('Escape closes the confirm without clearing', async () => {
    signInFake();
    await downloadAlbum();
    renderApp('/settings');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Clear all downloads' }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opfs.root.downloads().size).toBe(2);
  });
});
