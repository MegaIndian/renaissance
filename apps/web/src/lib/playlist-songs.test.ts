import type { Playlist } from '@renaissance/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  forgetPlaylistSongs,
  playlistSongIds,
  refreshPlaylistSongs,
  rememberPlaylistSongs,
} from './playlist-songs';

const playlist = (id: string, trackCount: number): Playlist => ({
  id,
  name: id,
  trackCount,
  isFavorite: false,
  playCount: 0,
});

afterEach(async () => {
  await forgetPlaylistSongs('acc');
  await forgetPlaylistSongs('other');
});

describe('the songs kept for each playlist (Q19)', () => {
  it('keeps what the server listed, per account, until that account forgets them', async () => {
    await rememberPlaylistSongs('acc', playlist('p1', 2), ['t1', 't2']);
    await rememberPlaylistSongs('other', playlist('p1', 1), ['t9']);
    expect(await playlistSongIds('acc', 'p1')).toEqual(['t1', 't2']);
    await forgetPlaylistSongs('acc');
    expect(await playlistSongIds('acc', 'p1')).toBeUndefined();
    expect(await playlistSongIds('other', 'p1')).toEqual(['t9']);
  });

  it('lists again only the playlists that changed or are a day old, and drops the ones gone', async () => {
    let now = 1_000;
    const clock = () => now;
    const songIds = vi.fn((id: string) => Promise.resolve(id === 'p2' ? ['t3'] : ['t1']));
    await refreshPlaylistSongs(
      'acc',
      [playlist('p1', 2), playlist('gone', 1)],
      songIds,
      undefined,
      clock,
    );
    songIds.mockClear();
    await refreshPlaylistSongs(
      'acc',
      [playlist('p1', 2), playlist('p2', 1)],
      songIds,
      undefined,
      clock,
    );
    expect(songIds.mock.calls.map((c) => c[0])).toEqual(['p2']);
    expect(await playlistSongIds('acc', 'p2')).toEqual(['t3']);
    expect(await playlistSongIds('acc', 'gone')).toBeUndefined();
    // A reorder changes neither count nor length: a day later it is listed again.
    songIds.mockClear();
    now += 25 * 60 * 60 * 1000;
    await refreshPlaylistSongs('acc', [playlist('p1', 2)], songIds, undefined, clock);
    expect(songIds.mock.calls.map((c) => c[0])).toEqual(['p1']);
  });

  it('a playlist whose listing fails is passed over; the others are still kept', async () => {
    await rememberPlaylistSongs('acc', playlist('p1', 2), ['t1', 't2']);
    await refreshPlaylistSongs('acc', [playlist('p1', 3), playlist('p2', 1)], (id) =>
      id === 'p1' ? Promise.reject(new Error('500')) : Promise.resolve(['t3']),
    );
    expect(await playlistSongIds('acc', 'p1')).toEqual(['t1', 't2']);
    expect(await playlistSongIds('acc', 'p2')).toEqual(['t3']);
  });

  it('a list the page kept while the pass waited is not overwritten', async () => {
    let answer: (ids: string[]) => void = () => undefined;
    const pass = refreshPlaylistSongs(
      'acc',
      [playlist('p1', 2)],
      () => new Promise<string[]>((resolve) => (answer = resolve)),
    );
    await vi.waitFor(() => expect(answer).not.toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 5));
    await rememberPlaylistSongs('acc', playlist('p1', 2), ['t2', 't1']);
    answer(['t1', 't2']);
    await pass;
    expect(await playlistSongIds('acc', 'p1')).toEqual(['t2', 't1']);
  });
});
