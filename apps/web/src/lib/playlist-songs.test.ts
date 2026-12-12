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

afterEach(() => forgetPlaylistSongs('acc'));

describe('the songs kept for each playlist (Q19)', () => {
  it('keeps what the server listed, per account, until that account forgets them', () => {
    rememberPlaylistSongs('acc', playlist('p1', 2), ['t1', 't2']);
    expect(playlistSongIds('acc', 'p1')).toEqual(['t1', 't2']);
    expect(playlistSongIds('other', 'p1')).toBeUndefined();
    forgetPlaylistSongs('acc');
    expect(playlistSongIds('acc', 'p1')).toBeUndefined();
  });

  it('fetches only the playlists that changed, and drops the ones gone', async () => {
    rememberPlaylistSongs('acc', playlist('p1', 2), ['t1', 't2']);
    rememberPlaylistSongs('acc', playlist('gone', 1), ['t9']);
    const songIds = vi.fn((id: string) => Promise.resolve(id === 'p2' ? ['t3'] : ['t1']));
    await refreshPlaylistSongs('acc', [playlist('p1', 2), playlist('p2', 1)], songIds);
    expect(songIds.mock.calls.map((c) => c[0])).toEqual(['p2']);
    expect(playlistSongIds('acc', 'p2')).toEqual(['t3']);
    expect(playlistSongIds('acc', 'gone')).toBeUndefined();
    await refreshPlaylistSongs('acc', [playlist('p1', 1)], songIds);
    expect(playlistSongIds('acc', 'p1')).toEqual(['t1']);
  });

  it('a fetch that fails stops the pass and keeps what it had', async () => {
    rememberPlaylistSongs('acc', playlist('p1', 2), ['t1', 't2']);
    await refreshPlaylistSongs('acc', [playlist('p1', 3)], () =>
      Promise.reject(new TypeError('Failed to fetch')),
    );
    expect(playlistSongIds('acc', 'p1')).toEqual(['t1', 't2']);
  });
});
