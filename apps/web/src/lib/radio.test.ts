import { RADIO_BATCH, RADIO_LOW_WATER, ServerError, UnreachableError } from '@renaissance/core';
import type { Track } from '@renaissance/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { signInFake, track } from '../test/fakes';
import type { FakeAdapterOptions } from '../test/fakes';
import { i18n, setLanguage } from './i18n';
import { libraryStore } from './library';
import {
  radioRefilling,
  radioStore,
  resetRadioForTests,
  startArtistRadio,
  startRadioFollower,
  startSongRadio,
  stopRadio,
} from './radio';
import { toastStore } from './toast';

const t = i18n.t.bind(i18n);
const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const names = ['Ravi', 'Asha', 'Kishore', 'Lata', 'Rafi', 'Mukesh'];
/** Sixty songs over six artists, as the server's mix would list them. */
const pool: Track[] = Array.from({ length: 60 }, (_, i) =>
  track(`m${String(i).padStart(2, '0')}`, {
    title: `Song ${i}`,
    artistName: names[i % names.length] ?? '',
    artistIds: [`ar-${i % names.length}`],
    genres: ['Filmi'],
  }),
);
const ravi = {
  id: 'ar-0',
  name: 'Ravi',
  ids: ['ar-0', 'ar-0b'],
  isFavorite: false,
  playCount: 0,
};

function setup(options: FakeAdapterOptions = {}) {
  setLanguage('en');
  localStorage.clear();
  toastStore.set(null);
  resetRadioForTests({ clock: () => NOW, seed: 42 });
  const fake = signInFake({
    mixes: {
      // The first id of a merged artist has no mix of its own; the second one does.
      artist: (id, limit) => (id === 'ar-0b' ? pool.slice(0, limit) : []),
      song: (id) => pool.filter((x) => x.id !== id).slice(0, 30),
    },
    ...options,
  });
  libraryStore.set((s) => ({ ...s, snapshot: { ...s.snapshot, tracks: pool } }));
  startRadioFollower();
  return fake;
}

const ids = (list: readonly Track[]) => list.map((x) => x.id);

describe('artist and song radio (F43)', () => {
  beforeEach(() => vi.useRealTimers());
  afterEach(() => resetRadioForTests());

  it('artist radio plays a batch from the artist mix, a few songs per artist, and says so', async () => {
    const { player, calls } = setup();
    expect(await startArtistRadio(ravi, t)).toBe(true);
    expect(calls.mixes).toEqual(['artist ar-0 100', 'artist ar-0b 100']);
    const { queue } = player.snapshot;
    expect(queue.items).toHaveLength(RADIO_BATCH);
    expect(queue.index).toBe(0);
    const perArtist = new Map<string, number>();
    for (const x of queue.items)
      perArtist.set(x.artistName, (perArtist.get(x.artistName) ?? 0) + 1);
    expect(perArtist.get('Ravi')).toBeLessThanOrEqual(4);
    for (const [name, n] of perArtist) if (name !== 'Ravi') expect(n).toBeLessThanOrEqual(2);
    for (let i = 1; i < queue.items.length; i++)
      expect(queue.items[i]!.artistName).not.toBe(queue.items[i - 1]!.artistName);
    expect(radioStore.get()?.source).toMatchObject({ kind: 'artist', name: 'Ravi' });
    expect(toastStore.get()?.message).toBe('Playing songs like Ravi');
    // The same seed gives the same radio.
    const first = ids(queue.items);
    resetRadioForTests({ clock: () => NOW, seed: 42 });
    await startArtistRadio(ravi, t);
    expect(ids(player.snapshot.queue.items)).toEqual(first);
  });

  it('tops up at three songs left, around the song playing, and never repeats a song', async () => {
    const { player, calls } = setup();
    await startArtistRadio(ravi, t);
    const first = ids(player.snapshot.queue.items);
    // Move on until three songs are left after the one playing.
    for (let i = 0; i < RADIO_BATCH - 1 - RADIO_LOW_WATER; i++) player.next();
    await vi.waitFor(() => expect(player.snapshot.queue.items.length).toBe(2 * RADIO_BATCH));
    const playing = player.snapshot.queue.items[player.snapshot.queue.index]!;
    expect(calls.mixes.slice(-3)).toEqual([
      'artist ar-0 150',
      'artist ar-0b 150',
      `song ${playing.id} 50`,
    ]);
    const all = ids(player.snapshot.queue.items);
    expect(all.slice(0, RADIO_BATCH)).toEqual(first);
    expect(new Set(all).size).toBe(all.length);
    expect(radioStore.get()?.round).toBe(2);
    // And again: still no song twice across the whole radio.
    for (let i = 0; i < RADIO_BATCH; i++) player.next();
    await vi.waitFor(() => expect(player.snapshot.queue.items.length).toBe(3 * RADIO_BATCH));
    const three = ids(player.snapshot.queue.items);
    expect(new Set(three).size).toBe(three.length);
  });

  it('song radio plays the song first, then songs like it', async () => {
    const { player, calls } = setup();
    const seed = pool[7]!;
    await startSongRadio(seed, t);
    expect(calls.mixes).toEqual([`song ${seed.id} 100`]);
    const queue = player.snapshot.queue;
    expect(queue.items[0]?.id).toBe(seed.id);
    expect(queue.items).toHaveLength(RADIO_BATCH);
    expect(ids(queue.items).filter((id) => id === seed.id)).toHaveLength(1);
    expect(toastStore.get()?.message).toBe('Playing songs like Song 7');
  });

  it('song radio on the song playing now keeps it playing and replaces what was waiting', async () => {
    const { player, audio } = setup();
    player.playTracks([pool[3]!, track('mine1'), track('mine2')], 0);
    await player.play();
    const loads = audio.log.filter((l) => l.startsWith('load')).length;
    await startSongRadio(pool[3]!, t);
    const { queue } = player.snapshot;
    expect(queue.index).toBe(0);
    expect(queue.items[0]?.id).toBe('m03');
    expect(ids(queue.items)).not.toContain('mine1');
    expect(queue.items).toHaveLength(RADIO_BATCH);
    // No new stream for the song already playing.
    expect(audio.log.filter((l) => l.startsWith('load'))).toHaveLength(loads);
    expect(radioStore.get()?.slots[0]).toEqual({ key: queue.keys[0], id: 'm03' });
    // Undo: the song still plays, and what was waiting after it is back.
    toastStore.get()?.undo?.();
    expect(player.snapshot.status).toBe('playing');
    expect(ids(player.snapshot.queue.items)).toEqual(['m03', 'mine1', 'mine2']);
    expect(audio.log.filter((l) => l.startsWith('load'))).toHaveLength(loads);
    expect(radioStore.get()).toBeNull();
  });

  it('undo after the song radio moved on to its next song puts the whole queue back', async () => {
    const { player } = setup();
    player.playTracks([pool[3]!, track('mine1')], 0);
    await player.play();
    await startSongRadio(pool[3]!, t);
    const undo = toastStore.get()?.undo;
    player.next();
    undo?.();
    expect(ids(player.snapshot.queue.items)).toEqual(['m03', 'mine1']);
    expect(player.snapshot.queue.index).toBe(0);
    expect(radioStore.get()).toBeNull();
  });

  it('a radio saved for a queue that is no longer there ends as soon as it loads', async () => {
    setup();
    await startArtistRadio(ravi, t);
    const saved = localStorage.getItem('renaissance.radio.u1');
    resetRadioForTests({ clock: () => NOW, seed: 42 });
    const { player } = signInFake();
    // The queue came back before the radio chunk did, and it is not the radio's.
    player.playTracks([track('other')], 0);
    localStorage.setItem('renaissance.radio.u1', saved ?? '');
    startRadioFollower();
    expect(radioStore.get()).toBeNull();
  });

  it('a server that does not answer is an outage, not the end of the radio', async () => {
    let down = false;
    const { player } = setup({
      mixes: {
        artist: (id, limit) => {
          // Jellyfin restarting answers 503; that is an outage too.
          if (down) throw new ServerError(503, '/Artists');
          return id === 'ar-0b' ? pool.slice(0, Math.min(limit, 12)) : [];
        },
        song: () => {
          if (down) throw new UnreachableError('/Items', 'network');
          return [];
        },
      },
    });
    libraryStore.set((s) => ({ ...s, snapshot: { ...s.snapshot, tracks: [] } }));
    await startArtistRadio(ravi, t);
    down = true;
    for (let i = 0; i < RADIO_BATCH - 1 - RADIO_LOW_WATER; i++) player.next();
    await vi.waitFor(() => expect(radioRefilling()).toBe(false));
    await Promise.resolve();
    expect(radioStore.get()?.exhausted).toBe(false);
    expect(player.snapshot.queue.items).toHaveLength(RADIO_BATCH);
    // Back again: the next song change tops up.
    down = false;
    player.next();
    await vi.waitFor(() => expect(player.snapshot.queue.items.length).toBeGreaterThan(RADIO_BATCH));
  });

  it('says once when everything like it has played, and stops asking', async () => {
    const { player, calls } = setup({
      mixes: { artist: (id) => (id === 'ar-0' ? pool.slice(0, 12) : []) },
    });
    libraryStore.set((s) => ({ ...s, snapshot: { ...s.snapshot, tracks: [] } }));
    await startArtistRadio(ravi, t);
    for (let i = 0; i < RADIO_BATCH - 1 - RADIO_LOW_WATER; i++) player.next();
    // Twelve songs over six artists: ten in the first batch, two in the second.
    await vi.waitFor(() => expect(player.snapshot.queue.items).toHaveLength(12));
    // Three left again after two more songs: nothing new to add.
    player.next();
    player.next();
    await vi.waitFor(() => expect(radioStore.get()?.exhausted).toBe(true));
    expect(toastStore.get()?.message).toBe('The radio has played everything like this');
    const asked = calls.mixes.length;
    player.next();
    await Promise.resolve();
    expect(calls.mixes).toHaveLength(asked);
  });

  it('falls back to the library when the server mixes nothing', async () => {
    const { player } = setup({ mixes: {} });
    await startArtistRadio(ravi, t);
    // Ravi's own songs first (four at most), then the rest of the library by shared genre.
    expect(player.snapshot.queue.items).toHaveLength(RADIO_BATCH);
  });

  it('says so and leaves the queue alone when there is nothing like it', async () => {
    const { player } = setup({ mixes: {} });
    libraryStore.set((s) => ({ ...s, snapshot: { ...s.snapshot, tracks: [] } }));
    player.playTracks([pool[0]!], 0);
    expect(await startArtistRadio({ ...ravi, id: 'nobody', ids: ['nobody'] }, t)).toBe(false);
    expect(ids(player.snapshot.queue.items)).toEqual(['m00']);
    expect(radioStore.get()).toBeNull();
    expect(toastStore.get()?.message).toBe('No songs like this in your library yet');
  });

  it('ends when something else is played, and Stop radio keeps the queue with an undo', async () => {
    const { player } = setup();
    await startArtistRadio(ravi, t);
    player.playTracks([track('album1'), track('album2')], 0);
    expect(radioStore.get()).toBeNull();

    await startArtistRadio(ravi, t);
    const queued = ids(player.snapshot.queue.items);
    stopRadio(t);
    expect(radioStore.get()).toBeNull();
    expect(ids(player.snapshot.queue.items)).toEqual(queued);
    expect(toastStore.get()?.message).toBe('Radio stopped; queued songs stay');
    // Stopped: no top-up at three songs left.
    for (let i = 0; i < RADIO_BATCH - 1 - RADIO_LOW_WATER; i++) player.next();
    await Promise.resolve();
    expect(player.snapshot.queue.items).toHaveLength(RADIO_BATCH);
    toastStore.get()?.undo?.();
    expect(radioStore.get()?.source.name).toBe('Ravi');
    await vi.waitFor(() => expect(player.snapshot.queue.items).toHaveLength(2 * RADIO_BATCH));
  });

  it('undo on the start puts the queue back as it was', async () => {
    const { player } = setup();
    player.playTracks([track('mine1'), track('mine2')], 1);
    await startArtistRadio(ravi, t);
    toastStore.get()?.undo?.();
    expect(radioStore.get()).toBeNull();
    expect(ids(player.snapshot.queue.items)).toEqual(['mine1', 'mine2']);
    expect(player.snapshot.queue.index).toBe(1);
  });

  it('is kept per user across a reload', async () => {
    setup();
    await startArtistRadio(ravi, t);
    const saved = JSON.parse(localStorage.getItem('renaissance.radio.u1') ?? 'null') as {
      source: { name: string };
    };
    expect(saved.source.name).toBe('Ravi');
    resetRadioForTests({ clock: () => NOW, seed: 42 });
    startRadioFollower();
    expect(radioStore.get()?.source.name).toBe('Ravi');
  });
});
