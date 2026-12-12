import type { Player, PlayerSnapshot, Track } from '@renaissance/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeDesktop } from '../test/desktop';
import { tracks } from '../test/fakes';
import { runCommand, startDesktop, trayLabels } from './desktop';
import { i18n, loadStrings, setLanguage } from './i18n';

/** Just enough of the Player for the bridge: its snapshot, a subscription and the transport. */
function fakePlayer(items: Track[] = [], status: PlayerSnapshot['status'] = 'idle') {
  const listeners = new Set<(s: PlayerSnapshot) => void>();
  let snapshot = { status, queue: { items, index: 0 } } as unknown as PlayerSnapshot;
  const player = {
    get snapshot() {
      return snapshot;
    },
    subscribe: (l: (s: PlayerSnapshot) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    toggle: vi.fn(),
    play: vi.fn(() => Promise.resolve()),
    pause: vi.fn(),
    next: vi.fn(),
    previous: vi.fn(),
  };
  const set = (next: Partial<PlayerSnapshot>): void => {
    snapshot = { ...snapshot, ...next };
    listeners.forEach((l) => l(snapshot));
  };
  return { player: player as unknown as Player & typeof player, set, listeners };
}

describe('desktop shell wiring', () => {
  let stop = (): void => undefined;
  beforeEach(async () => {
    await setLanguage('en');
    await loadStrings(['desktop']);
  });
  afterEach(() => stop());

  it('each tray and media-key word drives the player', () => {
    const { player } = fakePlayer();
    runCommand(player, 'toggle');
    runCommand(player, 'play');
    runCommand(player, 'pause');
    runCommand(player, 'next');
    runCommand(player, 'previous');
    expect(player.toggle).toHaveBeenCalledOnce();
    expect(player.play).toHaveBeenCalledOnce();
    expect(player.pause).toHaveBeenCalledOnce();
    expect(player.next).toHaveBeenCalledOnce();
    expect(player.previous).toHaveBeenCalledOnce();
  });

  it('the tray learns the song and whether it plays, once per change, and the bridge stops on undo', () => {
    const { bridge, state, send, listeners } = fakeDesktop();
    const { player, set } = fakePlayer([tracks[0]!], 'paused');
    stop = startDesktop(bridge, { player, i18n });
    expect(state.nowPlaying).toEqual([
      { title: tracks[0]!.title, artist: tracks[0]!.artistName, playing: false },
    ]);
    set({ status: 'playing' });
    set({ position: 12 } as Partial<PlayerSnapshot>);
    expect(state.nowPlaying).toHaveLength(2);
    expect(state.nowPlaying[1]?.playing).toBe(true);
    set({ queue: { items: [], index: 0 } } as unknown as Partial<PlayerSnapshot>);
    expect(state.nowPlaying.at(-1)).toEqual({ title: null, artist: null, playing: true });

    send('next');
    expect(player.next).toHaveBeenCalledOnce();
    stop();
    stop = () => undefined;
    expect(listeners.size).toBe(0);
  });

  it("the tray speaks the page's language and follows a switch", async () => {
    const { bridge, state } = fakeDesktop();
    const { player } = fakePlayer();
    stop = startDesktop(bridge, { player, i18n });
    expect(state.labels[0]).toEqual(trayLabels(i18n.t.bind(i18n)));
    expect(state.labels[0]?.quit).toBe('Quit Renaissance');
    await setLanguage('gu');
    await loadStrings(['desktop']);
    expect(state.labels.at(-1)?.play).toBe('વગાડો');
    await setLanguage('en');
  });
});
