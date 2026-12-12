import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { LibraryIndex, buildSnapshot } from '@renaissance/core';

import { setLanguage } from '../lib/i18n';
import { libraryStore } from '../lib/library';
import { settingsStore, updateSettings } from '../lib/settings';
import { renderApp } from '../test/render';
import { signInFake } from '../test/fakes';
import { setViewport } from '../test/setup';
import { fakeAudio, fakeDesktop, installDesktop } from '../test/desktop';

describe('Settings', () => {
  afterEach(() => {
    updateSettings({
      mode: 'simple',
      theme: 'system',
      wifiQuality: 'lossless',
      albumAwareShuffle: false,
    });
    setLanguage('en');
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
    expect(screen.getByText(/Version \d/)).toBeInTheDocument();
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
    expect(await screen.findByText('0 songs · 0 albums · 0 artists')).toBeInTheDocument();
  });

  it('the theme, language and network groups have a visible caption, not only an aria-label (design AC)', async () => {
    setLanguage('en');
    renderApp('/settings');
    const theme = await screen.findByRole('radiogroup', { name: 'Theme' });
    const main = within(screen.getByRole('main'));
    for (const [name, group] of [
      ['Theme', theme],
      ['Language', main.getByRole('radiogroup', { name: 'Language' })],
      ['Network', main.getByRole('radiogroup', { name: 'Network' })],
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

  it('the desktop section shows only in the desktop app: open at login and the download folder', async () => {
    setLanguage('en');
    signInFake();
    const web = renderApp('/settings');
    expect(await screen.findByRole('button', { name: 'Rebuild library' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Desktop app' })).not.toBeInTheDocument();
    web.unmount();

    const { bridge, state } = fakeDesktop();
    const remove = installDesktop(bridge);
    try {
      renderApp('/settings');
      const section = await screen.findByRole('region', { name: 'Desktop app' });
      const box = within(section).getByRole('checkbox', { name: /Open at login/ });
      await waitFor(() => expect(box).toBeEnabled());
      expect(box).not.toBeChecked();
      expect(
        within(section).getByText('Not chosen yet. The first download asks where to save.'),
      ).toBeInTheDocument();
      const user = userEvent.setup();
      await user.click(box);
      expect(bridge.setAutostart).toHaveBeenCalledWith(true);
      await waitFor(() => expect(box).toBeChecked());
      expect(state.autostart).toBe(true);
      await user.click(within(section).getByRole('button', { name: 'Choose folder' }));
      expect(await within(section).findByText('/Users/me/Music/Renaissance')).toBeInTheDocument();
      // A folder chosen elsewhere (the first download's dialog) shows when the window is back in focus.
      state.folder = '/Volumes/Music';
      window.dispatchEvent(new Event('focus'));
      expect(await within(section).findByText('/Volumes/Music')).toBeInTheDocument();
    } finally {
      remove();
    }
  });

  it('a refused open-at-login change puts the box back and says so', async () => {
    setLanguage('en');
    signInFake();
    const { bridge } = fakeDesktop({ autostart: true });
    bridge.setAutostart.mockImplementation(() => Promise.reject(new Error('autostart-failed')));
    const remove = installDesktop(bridge);
    try {
      renderApp('/settings');
      const box = await screen.findByRole('checkbox', { name: /Open at login/ });
      await waitFor(() => expect(box).toBeChecked());
      await userEvent.setup().click(box);
      await waitFor(() => expect(box).toBeChecked());
      expect(await screen.findByText('Open at login could not be changed')).toBeInTheDocument();
    } finally {
      remove();
    }
  });

  it('bit-perfect output is in Playback in the desktop app: mode, device and what it means', async () => {
    setLanguage('en');
    signInFake();
    const engine = fakeAudio();
    const { bridge } = fakeDesktop({ audio: engine.audio });
    const remove = installDesktop(bridge);
    try {
      renderApp('/settings');
      const playback = await screen.findByRole('region', { name: 'Playback' });
      const mode = await within(playback).findByRole('radiogroup', { name: 'Output' });
      expect(within(mode).getByRole('radio', { name: 'Normal' })).toBeChecked();
      expect(within(playback).queryByLabelText('Device')).not.toBeInTheDocument();
      const user = userEvent.setup();
      await user.click(within(mode).getByRole('radio', { name: 'Bit-perfect' }));
      expect(engine.audio.setSettings).toHaveBeenCalledWith({ mode: 'bitPerfect', device: null });
      expect(
        await within(playback).findByText(/other apps on this device are silent/),
      ).toBeInTheDocument();
      const device = within(playback).getByLabelText('Device');
      expect(
        within(device).getByRole('option', { name: 'System output (MacBook Pro Speakers)' }),
      ).toBeInTheDocument();
      await user.selectOptions(device, 'USB DAC');
      expect(engine.audio.setSettings).toHaveBeenLastCalledWith({
        mode: 'bitPerfect',
        device: 'USB DAC',
      });
      expect(
        within(playback).getByText('Bit-perfect is on. The format shows here while a song plays.'),
      ).toBeInTheDocument();
    } finally {
      remove();
    }
  });

  it('no Output setting where the shell has no engine', async () => {
    setLanguage('en');
    signInFake();
    const { bridge } = fakeDesktop({ audio: fakeAudio({ supported: false }).audio });
    const remove = installDesktop(bridge);
    try {
      renderApp('/settings');
      await screen.findByRole('region', { name: 'Desktop app' });
      expect(screen.queryByRole('radiogroup', { name: 'Output' })).not.toBeInTheDocument();
    } finally {
      remove();
    }
  });
});
