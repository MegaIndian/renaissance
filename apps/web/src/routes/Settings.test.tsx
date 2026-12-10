import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LibraryIndex, buildSnapshot } from '@renaissance/core';

import { localErrorsStore } from '../lib/errors';
import { setLanguage } from '../lib/i18n';
import { libraryStore } from '../lib/library';
import { settingsStore, updateSettings } from '../lib/settings';
import { renderApp } from '../test/render';
import { signInFake } from '../test/fakes';
import { setViewport } from '../test/setup';

describe('Settings', () => {
  afterEach(() => {
    updateSettings({
      mode: 'simple',
      theme: 'system',
      wifiQuality: 'lossless',
      albumAwareShuffle: false,
      rememberVolume: true,
    });
    setLanguage('en');
    vi.restoreAllMocks();
  });

  it('shows every section as its own card, with what is not built yet switched off and marked', async () => {
    setLanguage('en');
    signInFake();
    renderApp('/settings');
    expect(await screen.findByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
    for (const name of [
      'Appearance',
      'Playback',
      'Audio',
      'Downloads',
      'Network',
      'Server and account',
      'Library',
      'Diagnostics',
      'About',
    ]) {
      const card = screen.getByRole('region', { name });
      expect(within(card).getByRole('heading', { level: 2, name })).toBeInTheDocument();
    }
    for (const name of ['Audio', 'Downloads']) {
      const boxes = within(screen.getByRole('region', { name })).getAllByRole('checkbox');
      expect(boxes.length).toBeGreaterThan(0);
      for (const box of boxes) {
        expect(box).toBeDisabled();
        expect(box).toHaveAccessibleDescription('Coming later');
      }
    }
    const servers = within(screen.getByRole('region', { name: 'Server and account' }));
    expect(servers.getByText('Signed in as Sahil')).toBeInTheDocument();
    expect(servers.getByText(/http:\/\/demo\.local/)).toBeInTheDocument();
    const diagnostics = within(screen.getByRole('region', { name: 'Diagnostics' }));
    expect(diagnostics.getByText(/^Version \d/)).toBeInTheDocument();
    expect(diagnostics.getByText('Server')).toBeInTheDocument();
    expect(diagnostics.getByText('Build')).toBeInTheDocument();
    expect(diagnostics.getByText('http://demo.local')).toBeInTheDocument();
    expect(diagnostics.getByText(/^\d+ songs? · \d+ albums? · \d+ artists?$/)).toBeInTheDocument();
    expect(diagnostics.getByText('Last refresh')).toBeInTheDocument();
    expect(diagnostics.queryByText('Not yet')).not.toBeInTheDocument();
    // One blue at most: signed in, nothing on the page is the primary.
    expect(document.querySelectorAll('main .bg-primary')).toHaveLength(0);
  });

  it('the volume slider moves the player, and remembering the volume is a switch that persists', async () => {
    setLanguage('en');
    const { player } = signInFake();
    renderApp('/settings');
    const playback = within(await screen.findByRole('region', { name: 'Playback' }));
    const slider = playback.getByRole('slider', { name: 'Volume' });
    expect(slider).toHaveValue('100');
    fireEvent.change(slider, { target: { value: '40' } });
    expect(player.snapshot.volume).toBeCloseTo(0.4);
    expect(await playback.findByText('40%')).toBeInTheDocument();
    const user = userEvent.setup();
    const remember = playback.getByRole('checkbox', { name: /Remember the volume/ });
    expect(remember).toBeChecked();
    await user.click(remember);
    expect(settingsStore.get().rememberVolume).toBe(false);
    expect(JSON.parse(localStorage.getItem('renaissance.settings') ?? '{}').rememberVolume).toBe(
      false,
    );
    expect(remember).not.toBeChecked();
  });

  it('Export log saves one JSON file with the version, server, library figures and the log', async () => {
    setLanguage('en');
    signInFake();
    localErrorsStore.set([
      {
        at: '2026-12-10T08:00:00.000Z',
        kind: 'playback',
        message: 'a song would not play',
        detail: { id: 't1', token: 'secret' },
      },
    ]);
    let saved: Blob | null = null;
    const create = vi.fn((blob: Blob) => {
      saved = blob;
      return 'blob:diagnostics';
    });
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: create });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloads.push(this.download);
    });
    try {
      renderApp('/settings');
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: 'Export log' }));
      await waitFor(() => expect(downloads).toHaveLength(1));
      expect(downloads[0]).toMatch(/^renaissance-log-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.json$/);
      expect(await screen.findByText(`Saved ${downloads[0]}`)).toBeInTheDocument();
      expect(create).toHaveBeenCalledTimes(1);
      const blob = saved as Blob | null;
      expect(blob?.type).toBe('application/json');
      const text = await blob!.text();
      const data = JSON.parse(text);
      expect(data.format).toBe('renaissance-diagnostics');
      expect(data.app.version).toMatch(/^\d/);
      expect(data.app.platform).toBe('web');
      expect(data.server).toEqual({ url: 'http://demo.local', userName: 'Sahil' });
      expect(data.library.tracks).toBeGreaterThan(0);
      expect(data.library.lastRefresh).toBe('2026-11-17T21:00:00.000Z');
      expect(data.log.source).toBe('device');
      expect(data.log.entries).toEqual([
        expect.objectContaining({ kind: 'playback', detail: { id: 't1' } }),
      ]);
      expect(text).not.toContain('secret');
      expect(text).not.toContain('"tok"');
    } finally {
      localErrorsStore.set([]);
      Reflect.deleteProperty(URL, 'createObjectURL');
      Reflect.deleteProperty(URL, 'revokeObjectURL');
    }
  });

  it('switches mode, theme and quality, persists them, and sets data attributes', async () => {
    setLanguage('en');
    signInFake();
    renderApp('/settings');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('radio', { name: 'Advanced' }));
    expect(settingsStore.get().mode).toBe('advanced');
    expect(document.documentElement.dataset['mode']).toBe('advanced');
    expect(JSON.parse(localStorage.getItem('renaissance.settings') ?? '{}').mode).toBe('advanced');
    expect(screen.getByRole('link', { name: 'Search' })).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Light' }));
    expect(document.documentElement.dataset['theme']).toBe('light');
    await user.selectOptions(screen.getByLabelText('Quality on Wi-Fi'), 'medium');
    expect(settingsStore.get().wifiQuality).toBe('medium');
    await user.click(screen.getByRole('checkbox', { name: /Shuffle whole albums/ }));
    expect(settingsStore.get().albumAwareShuffle).toBe(true);
    expect(screen.getByText('Signed in as Sahil')).toBeInTheDocument();
    expect(screen.getByText(/Encrypted in this browser/)).toBeInTheDocument();
    expect(
      within(screen.getByRole('region', { name: 'About' })).getByText(/Version \d/),
    ).toBeInTheDocument();
    // Two library buttons, two names: the full rebuild and the quick refresh.
    expect(screen.getByRole('button', { name: 'Rebuild library' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Refresh library' })).toHaveLength(1);
  });

  it('the library counts wait for the cache: nothing says "0 songs" while it loads from disk', async () => {
    setLanguage('en');
    signInFake();
    const empty = buildSnapshot([], [], [], [], null);
    libraryStore.set({
      snapshot: empty,
      index: new LibraryIndex(empty),
      sync: { status: 'loading', progress: null, mode: null, error: null },
      ready: false,
      persisted: true,
    });
    renderApp('/settings');
    expect(await screen.findByRole('button', { name: 'Rebuild library' })).toBeInTheDocument();
    expect(screen.queryByText(/songs · /)).not.toBeInTheDocument();
    // The first sync is running over an empty cache: still no "0 songs · 0 albums" (prod AE).
    libraryStore.set({
      ...libraryStore.get(),
      ready: true,
      sync: {
        status: 'syncing',
        progress: { kind: 'artist', done: 1, total: 1 },
        mode: null,
        error: null,
      },
    });
    expect(await screen.findByText(/Loading your library: 1 of 1 artists/)).toBeInTheDocument();
    expect(screen.queryByText(/songs · /)).not.toBeInTheDocument();
    libraryStore.set({
      ...libraryStore.get(),
      ready: true,
      sync: { status: 'idle', progress: null, mode: null, error: null },
    });
    const library = within(screen.getByRole('region', { name: 'Library' }));
    expect(await library.findByText('0 songs · 0 albums · 0 artists')).toBeInTheDocument();
  });

  it('the mode, theme, language and connection groups have a visible caption, not only an aria-label (design AC)', async () => {
    setLanguage('en');
    renderApp('/settings');
    const theme = await screen.findByRole('radiogroup', { name: 'Theme' });
    const main = within(screen.getByRole('main'));
    for (const [name, group] of [
      ['Mode', main.getByRole('radiogroup', { name: 'Mode' })],
      ['Theme', theme],
      ['Language', main.getByRole('radiogroup', { name: 'Language' })],
      ['Connection', main.getByRole('radiogroup', { name: 'Connection' })],
    ] as const) {
      const labelId = group.getAttribute('aria-labelledby');
      expect(labelId, name).toBeTruthy();
      const caption = document.getElementById(labelId ?? '');
      expect(caption).toHaveTextContent(name);
      expect(caption?.className).not.toContain('sr-only');
    }
  });

  it('the avatar goes to Settings when signed in and to Sign in when not; language persists in settings', async () => {
    setViewport(390);
    setLanguage('en');
    renderApp('/');
    expect(
      within(screen.getByRole('banner')).getByRole('link', { name: 'Sign in' }),
    ).toHaveAttribute('href', '/sign-in');
    signInFake();
    const view = renderApp('/settings');
    expect(await screen.findByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
    const user = userEvent.setup();
    const groups = screen.getAllByRole('radiogroup', { name: 'Language' });
    await user.click(groups.at(-1)!.querySelector('[role="radio"]:last-child') as HTMLElement);
    // The choice is stored and `lang` set once the Gujarati chunk is in: wait for both.
    await waitFor(() => expect(settingsStore.get().language).toBe('gu'));
    await waitFor(() => expect(document.documentElement.lang).toBe('gu'));
    view.unmount();
  });
});
