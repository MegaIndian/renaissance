import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { announcementStore } from '../lib/announce';
import { setLanguage } from '../lib/i18n';
import { resetShortcutsForTests, shortcutsOpenStore } from '../lib/shortcuts';
import { dismissToast, holdToast, toast, toastStore } from '../lib/toast';
import { signInFake, tracks } from '../test/fakes';
import { renderApp, renderWithI18n } from '../test/render';
import { setViewport } from '../test/setup';
import { Announcer } from './Announcer';
import { TrackList } from './TrackList';

afterEach(() => {
  resetShortcutsForTests();
  announcementStore.set(null);
  dismissToast();
  vi.useRealTimers();
});

const region = () => document.querySelector('[aria-live="polite"][aria-atomic="true"]');

describe('Announcer (F68)', () => {
  it('says each song that starts, not the one restored paused on load', async () => {
    setLanguage('en');
    const { player } = signInFake();
    player.restore({ ...player.snapshot.queue, items: tracks, index: 0 });
    renderWithI18n(<Announcer />);
    expect(region()).toHaveTextContent('');
    act(() => player.playTracks(tracks, 1));
    await waitFor(() =>
      expect(region()).toHaveTextContent(
        `Now playing ${tracks[1]!.title} by ${tracks[1]!.artistName}`,
      ),
    );
    act(() => player.next());
    await waitFor(() => expect(region()).toHaveTextContent(`Now playing ${tracks[2]!.title}`));
  });

  it('runs the player shortcuts on the page and reads out the volume and mute', async () => {
    setLanguage('en');
    const { player } = signInFake();
    player.playTracks(tracks, 0);
    player.setVolume(0.5);
    renderWithI18n(
      <>
        <Announcer />
        <input aria-label="Box" />
      </>,
    );
    const user = userEvent.setup();
    const toggle = vi.spyOn(player, 'toggle');
    const next = vi.spyOn(player, 'next');
    await user.keyboard(' ');
    expect(toggle).toHaveBeenCalledOnce();
    await user.keyboard('n');
    expect(next).toHaveBeenCalledOnce();
    await user.keyboard('{Shift>}{ArrowUp}{/Shift}');
    expect(player.snapshot.volume).toBe(0.6);
    expect(region()).toHaveTextContent('Volume 60%');
    await user.keyboard('m');
    expect(player.snapshot.volume).toBe(0);
    expect(region()).toHaveTextContent('Muted');
    await user.keyboard('m');
    expect(player.snapshot.volume).toBe(0.6);
    // Typing in a box is typing.
    await user.click(screen.getByRole('textbox', { name: 'Box' }));
    await user.keyboard('n m');
    expect(next).toHaveBeenCalledOnce();
    expect(toggle).toHaveBeenCalledOnce();
    expect(screen.getByRole('textbox', { name: 'Box' })).toHaveValue('n m');
  });
});

describe('keys with nothing to play (F68)', () => {
  it('leave Space and the arrows to the page when the queue is empty', () => {
    setLanguage('en');
    signInFake();
    renderWithI18n(<Announcer />);
    for (const key of [' ', 'ArrowRight', 'n']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      expect(event.defaultPrevented, key).toBe(false);
    }
    const mute = new KeyboardEvent('keydown', { key: 'm', bubbles: true, cancelable: true });
    document.body.dispatchEvent(mute);
    expect(mute.defaultPrevented).toBe(true);
  });
});

describe('the shortcuts list (F68)', () => {
  it('opens with ?, traps Tab, closes with Escape and gives focus back', async () => {
    setLanguage('en');
    setViewport(1280);
    renderApp('/settings');
    const user = userEvent.setup();
    const button = await screen.findByRole('button', { name: 'Keyboard shortcuts' });
    button.focus();
    await user.keyboard('?');
    const dialog = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveTextContent('Play or pause');
    expect(dialog).toHaveTextContent('Mute or unmute');
    // The close button is the only control: Tab stays on it.
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(shortcutsOpenStore.get()).toBe(false);
    expect(document.activeElement).toBe(button);
    // And from the button in Settings.
    await user.click(button);
    expect(await screen.findByRole('dialog', { name: 'Keyboard shortcuts' })).toBeInTheDocument();
  });
});

describe('roving focus in a long list (F68)', () => {
  it('is one Tab stop; ↑ ↓ Home End move between rows on the same control', async () => {
    setLanguage('en');
    signInFake();
    renderWithI18n(
      <>
        <button>Before</button>
        <TrackList tracks={tracks} />
        <button>After</button>
      </>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Before' }));
    await user.tab();
    const first = screen.getByRole('button', {
      name: new RegExp(`^Play ${tracks[0]!.title}(,|$)`),
    });
    expect(document.activeElement).toBe(first);
    // The row's heart and menu are next; then Tab leaves the list instead of walking every song.
    await user.tab();
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'After' }));
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(first);
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: new RegExp(`^Play ${tracks[1]!.title}(,|$)`) }),
    );
    await user.keyboard('{End}');
    const last = tracks[tracks.length - 1]!;
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: new RegExp(`^Play ${last.title}(,|$)`) }),
    );
    // On the heart, ↑ lands on the heart of the row above.
    await user.tab();
    const heart = document.activeElement;
    expect(heart?.getAttribute('aria-label')).toMatch(/favourites/i);
    await user.keyboard('{ArrowUp}');
    const above = tracks[tracks.length - 2]!;
    expect(document.activeElement?.closest('[data-index]')?.textContent).toContain(above.title);
    expect(document.activeElement?.getAttribute('aria-label')).toMatch(/favourites/i);
    await user.keyboard('{Home}');
    expect(document.activeElement?.closest('[data-index]')).toHaveAttribute('data-index', '0');
  });
});

describe('toasts hold while used (F68)', () => {
  it('stays while the pointer or focus is on it and leaves its full time after', () => {
    vi.useFakeTimers();
    toast('Added Carefree to favourites');
    holdToast(true);
    vi.advanceTimersByTime(10_000);
    expect(toastStore.get()?.message).toBe('Added Carefree to favourites');
    holdToast(false);
    vi.advanceTimersByTime(3_900);
    expect(toastStore.get()).not.toBeNull();
    vi.advanceTimersByTime(200);
    expect(toastStore.get()).toBeNull();
    // A new toast is not held by what held the last one (a focused Undo that left without a blur).
    toast('Removed Carefree from favourites', { undo: () => undefined });
    holdToast(true);
    toast('Added Carefree to the queue');
    vi.advanceTimersByTime(4_100);
    expect(toastStore.get()).toBeNull();
  });

  it('reads a failure out at once', () => {
    setLanguage('en');
    renderApp('/');
    act(() => toast('Could not add Carefree', { tone: 'danger' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not add Carefree');
  });
});
