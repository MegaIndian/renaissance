import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { setLanguage } from '../lib/i18n';
import { settingsStore, updateSettings } from '../lib/settings';
import { signInFake, tracks } from '../test/fakes';
import { renderApp } from '../test/render';
import { setViewport } from '../test/setup';

const podcast = tracks.map((t, i) => ({ ...t, id: `pod${i}`, genres: ['Podcast'] }));

describe('playback speed (F29)', () => {
  afterEach(() => updateSettings({ mode: 'simple', talkSpeed: 1, musicSpeed: null }));

  it('Now playing offers speed on talk in simple mode: slider steps 0.05 by keyboard, presets, remembered', async () => {
    setLanguage('en');
    setViewport(390);
    const { player } = signInFake();
    player.playTracks(podcast, 0);
    renderApp('/now-playing');
    const user = userEvent.setup();
    const main = within(await screen.findByRole('main'));
    await user.click(await main.findByRole('button', { name: /more/i }));
    await user.click(screen.getByRole('menuitem', { name: /Playback speed/ }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Playback speed' }));
    expect(
      dialog.getByText('Kept for every podcast and audiobook until you change it.'),
    ).toBeInTheDocument();
    const slider = dialog.getByRole('slider', { name: 'Speed' });
    expect(slider).toHaveAttribute('aria-valuetext', '1×');
    expect(slider).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(player.snapshot.rate).toBe(1.05);
    expect(slider).toHaveAttribute('aria-valuetext', '1.05×');
    const presets = within(dialog.getByRole('group', { name: 'Preset speeds' }));
    expect(presets.getAllByRole('button').map((b) => b.textContent)).toEqual([
      '0.75×',
      '1×',
      '1.25×',
      '1.5×',
      '2×',
    ]);
    await user.click(presets.getByRole('button', { name: '1.5×' }));
    expect(presets.getByRole('button', { name: '1.5×' })).toHaveAttribute('aria-pressed', 'true');
    expect(player.snapshot.rate).toBe(1.5);
    expect(settingsStore.get().talkSpeed).toBe(1.5);
    // Talk has nothing to keep: there is no music switch.
    expect(dialog.queryByRole('checkbox')).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    // The next episode starts at the same speed.
    player.next();
    expect(player.snapshot.rate).toBe(1.5);
  });

  it('simple mode hides speed on music; advanced shows it, and a kept music speed is pinned', async () => {
    setLanguage('en');
    setViewport(390);
    const { player } = signInFake();
    player.playTracks(tracks, 0);
    renderApp('/now-playing');
    const user = userEvent.setup();
    const main = within(await screen.findByRole('main'));
    await user.click(await main.findByRole('button', { name: /more/i }));
    expect(screen.queryByRole('menuitem', { name: /Playback speed/ })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    updateSettings({ mode: 'advanced' });
    await user.click(main.getByRole('button', { name: /more/i }));
    await user.click(screen.getByRole('menuitem', { name: /Playback speed/ }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Playback speed' }));
    expect(
      dialog.getByText('Songs start at 1× unless you keep a speed for all music.'),
    ).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: '1.25×' }));
    expect(settingsStore.get().musicSpeed).toBeNull();
    const keep = dialog.getByRole('checkbox', { name: 'Keep this speed for all music' });
    expect(keep).not.toBeChecked();
    await user.click(keep);
    expect(settingsStore.get().musicSpeed).toBe(1.25);
    player.next();
    expect(player.snapshot.rate).toBe(1.25);
    await user.click(keep);
    expect(settingsStore.get().musicSpeed).toBeNull();
    player.next();
    expect(player.snapshot.rate).toBe(1);
  });

  it('the desktop player bar shows the speed button on talk in simple mode, and not on music', async () => {
    setLanguage('en');
    setViewport(1280);
    const { player } = signInFake();
    player.playTracks(tracks, 0);
    renderApp('/');
    const footer = within(await screen.findByRole('contentinfo'));
    expect(footer.queryByRole('button', { name: /Playback speed/ })).not.toBeInTheDocument();
    player.playTracks(podcast, 0);
    updateSettings({ talkSpeed: 1.25 });
    player.next();
    const button = await footer.findByRole('button', { name: 'Playback speed, 1.25×' });
    expect(button).toHaveAttribute('aria-haspopup', 'dialog');
    await userEvent.setup().click(button);
    expect(await screen.findByRole('dialog', { name: 'Playback speed' })).toBeInTheDocument();
  });
});

describe('playback speed in the bar, simple mode, a pinned music speed', () => {
  afterEach(() => updateSettings({ mode: 'simple', talkSpeed: 1, musicSpeed: null }));

  it('keeps the dialog open when the speed goes back to 1× and the button would hide', async () => {
    setLanguage('en');
    setViewport(1280);
    updateSettings({ musicSpeed: 1.25 });
    const { player } = signInFake();
    player.playTracks(tracks, 0);
    renderApp('/');
    const user = userEvent.setup();
    const footer = within(await screen.findByRole('contentinfo'));
    await user.click(await footer.findByRole('button', { name: 'Playback speed, 1.25×' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Playback speed' }));
    await user.click(dialog.getByRole('checkbox', { name: 'Keep this speed for all music' }));
    await user.click(dialog.getByRole('button', { name: '1×' }));
    expect(player.snapshot.rate).toBe(1);
    expect(screen.getByRole('dialog', { name: 'Playback speed' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(footer.queryByRole('button', { name: /Playback speed/ })).not.toBeInTheDocument();
  });
});
