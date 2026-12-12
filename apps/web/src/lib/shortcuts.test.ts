import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PlayerSnapshot } from '@renaissance/core';

import { resetShortcutsForTests, runShortcut, shortcutFor, shortcutsOpenStore } from './shortcuts';

function key(
  k: string,
  target: EventTarget | null = document.body,
  extra: Partial<KeyboardEvent> = {},
): Parameters<typeof shortcutFor>[0] {
  return {
    key: k,
    target,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    defaultPrevented: false,
    ...extra,
  };
}

function mount(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  document.body.append(host);
  return host;
}

afterEach(() => {
  document.body.innerHTML = '';
  resetShortcutsForTests();
});

describe('shortcutFor', () => {
  it('maps Space, the arrows, N, P, M and ? on the page', () => {
    expect(shortcutFor(key(' '))).toBe('toggle');
    expect(shortcutFor(key('ArrowLeft'))).toBe('seekBack');
    expect(shortcutFor(key('ArrowRight'))).toBe('seekForward');
    expect(shortcutFor(key('ArrowUp', document.body, { shiftKey: true }))).toBe('volumeUp');
    expect(shortcutFor(key('ArrowDown', document.body, { shiftKey: true }))).toBe('volumeDown');
    expect(shortcutFor(key('n'))).toBe('next');
    expect(shortcutFor(key('N'))).toBe('next'); // Caps Lock
    expect(shortcutFor(key('p'))).toBe('previous');
    expect(shortcutFor(key('m'))).toBe('mute');
    expect(shortcutFor(key('?', document.body, { shiftKey: true }))).toBe('help');
  });

  it('leaves plain ↑ and ↓ to scroll the page, and other keys alone', () => {
    expect(shortcutFor(key('ArrowUp'))).toBeNull();
    expect(shortcutFor(key('ArrowDown'))).toBeNull();
    expect(shortcutFor(key('x'))).toBeNull();
    expect(shortcutFor(key('Enter'))).toBeNull();
    expect(shortcutFor(key('n', document.body, { shiftKey: true }))).toBeNull();
  });

  it('never fires while typing in a box', () => {
    const host = mount(
      '<input type="search" /><textarea></textarea><select><option>a</option></select><div contenteditable="true"><span>x</span></div>',
    );
    for (const target of [
      host.querySelector('input'),
      host.querySelector('textarea'),
      host.querySelector('select'),
      host.querySelector('[contenteditable] span'),
    ]) {
      for (const k of [' ', 'n', 'p', 'm', '?', 'ArrowLeft']) {
        expect(shortcutFor(key(k, target)), `${k} in ${target?.nodeName}`).toBeNull();
      }
    }
  });

  it('leaves Space to a button or link, and the arrows to radio groups and grids', () => {
    const host = mount(`
      <button id="b">Play</button><a id="a" href="/x">x</a>
      <div role="radiogroup"><button role="radio" id="r">Simple</button></div>
      <div data-roving="grid"><a id="card" href="/album/1">Album</a></div>
      <div data-roving="rows"><button id="row">Song</button></div>
    `);
    const at = (id: string) => host.querySelector(`#${id}`);
    expect(shortcutFor(key(' ', at('b')))).toBeNull();
    expect(shortcutFor(key(' ', at('a')))).toBeNull();
    // Letters still work on a focused button: it has no use for them.
    expect(shortcutFor(key('n', at('b')))).toBe('next');
    expect(shortcutFor(key('ArrowRight', at('b')))).toBe('seekForward');
    expect(shortcutFor(key('ArrowLeft', at('r')))).toBeNull();
    expect(shortcutFor(key('ArrowLeft', at('card')))).toBeNull();
    // A one-column list owns ↑ and ↓ only: ← and → still seek there.
    expect(shortcutFor(key('ArrowLeft', at('row')))).toBe('seekBack');
  });

  it('gives every key to a focused menu, list box or dialog, and to an open menu or modal dialog', () => {
    const keys = [' ', 'n', 'p', 'm', '?', 'ArrowLeft', 'ArrowRight'];
    for (const [popup, blocksOutside] of [
      ['<div role="menu"><button role="menuitem" id="in">Play next</button></div>', true],
      ['<div role="dialog" aria-modal="true"><button id="in">OK</button></div>', true],
      // The Ask bar's list stays on screen after Tab leaves the box: it holds the keys only with focus.
      ['<div role="listbox"><div role="option" id="in" tabindex="-1">Song</div></div>', false],
      ['<div role="dialog"><button id="in">OK</button></div>', false],
    ] as const) {
      const host = mount(`<button id="out">More options</button>${popup}`);
      for (const k of keys) {
        expect(shortcutFor(key(k, host.querySelector('#in'))), `${k} inside ${popup}`).toBeNull();
      }
      const outside = shortcutFor(key('n', host.querySelector('#out')));
      expect(outside, `n outside ${popup}`).toBe(blocksOutside ? null : 'next');
      host.remove();
      // Closed again: the keys are the player's.
      expect(shortcutFor(key('n'))).toBe('next');
    }
  });

  it('stands aside for modifiers, a handled key, an input method, a held key and an open dialog', () => {
    expect(shortcutFor(key('n', document.body, { ctrlKey: true }))).toBeNull();
    expect(shortcutFor(key('n', document.body, { metaKey: true }))).toBeNull();
    expect(shortcutFor(key('n', document.body, { altKey: true }))).toBeNull();
    expect(shortcutFor(key('n', document.body, { defaultPrevented: true }))).toBeNull();
    expect(shortcutFor({ ...key('n'), isComposing: true })).toBeNull();
    expect(shortcutFor(key(' ', document.body, { repeat: true }))).toBeNull();
    expect(shortcutFor(key('n', document.body, { repeat: true }))).toBeNull();
    // Holding an arrow keeps seeking.
    expect(shortcutFor(key('ArrowRight', document.body, { repeat: true }))).toBe('seekForward');
    mount('<div role="dialog" aria-modal="true"><button>OK</button></div>');
    expect(shortcutFor(key('n'))).toBeNull();
    expect(shortcutFor(key('?'))).toBeNull();
  });
});

describe('runShortcut', () => {
  function fakePlayer(
    snapshot: { index?: number; position?: number; duration?: number; volume?: number } = {},
  ) {
    const state = {
      queue: { index: snapshot.index ?? 0 },
      position: snapshot.position ?? 30,
      duration: snapshot.duration ?? 200,
      volume: snapshot.volume ?? 0.5,
    };
    const player = {
      get snapshot() {
        return state as unknown as PlayerSnapshot;
      },
      toggle: vi.fn(),
      next: vi.fn(),
      previous: vi.fn(),
      seek: vi.fn(),
      setVolume: vi.fn((v: number) => {
        state.volume = v;
      }),
    };
    return player;
  }

  beforeEach(() => resetShortcutsForTests());

  it('plays, skips and seeks ten seconds, within the song', () => {
    const player = fakePlayer({ position: 5, duration: 12 });
    runShortcut('toggle', player);
    runShortcut('next', player);
    runShortcut('previous', player);
    runShortcut('seekBack', player);
    runShortcut('seekForward', player);
    expect(player.toggle).toHaveBeenCalledOnce();
    expect(player.next).toHaveBeenCalledOnce();
    expect(player.previous).toHaveBeenCalledOnce();
    expect(player.seek.mock.calls).toEqual([[0], [12]]);
  });

  it('does nothing to the transport with an empty queue', () => {
    const player = fakePlayer({ index: -1 });
    // False: the key did nothing, so it keeps its usual job (Space and the arrows scroll).
    for (const action of ['toggle', 'next', 'previous', 'seekBack', 'seekForward'] as const) {
      expect(runShortcut(action, player)).toBe(false);
    }
    expect(player.toggle).not.toHaveBeenCalled();
    expect(player.seek).not.toHaveBeenCalled();
  });

  it('steps the volume by a tenth between silent and full, and says where it is', () => {
    const player = fakePlayer({ volume: 0.95 });
    expect(runShortcut('volumeUp', player)).toEqual({ volume: 1 });
    expect(runShortcut('volumeUp', player)).toEqual({ volume: 1 });
    expect(runShortcut('volumeDown', player)).toEqual({ volume: 0.9 });
    const quiet = fakePlayer({ volume: 0.05 });
    expect(runShortcut('volumeDown', quiet)).toEqual({ volume: 0 });
  });

  it('mutes and brings back the volume it had', () => {
    const player = fakePlayer({ volume: 0.4 });
    expect(runShortcut('mute', player)).toEqual({ muted: true });
    expect(player.snapshot.volume).toBe(0);
    expect(runShortcut('mute', player)).toEqual({ volume: 0.4 });
    expect(player.snapshot.volume).toBe(0.4);
  });

  it('opens the list of shortcuts', async () => {
    expect(shortcutsOpenStore.get()).toBe(false);
    runShortcut('help', fakePlayer());
    // Once its strings are in.
    await vi.waitFor(() => expect(shortcutsOpenStore.get()).toBe(true));
  });
});
