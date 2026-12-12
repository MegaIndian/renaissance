import { describe, expect, it } from 'vitest';

import type { DownloadGroupView } from '../src/downloads';
import {
  diffTrackIds,
  holdCounts,
  isKeptSynced,
  keepStatus,
  releasedIds,
  unchanged,
} from '../src/keep-synced';

describe('song list diff', () => {
  it('lists the songs added and removed, in their order', () => {
    expect(diffTrackIds(['a', 'b', 'c'], ['a', 'd', 'c', 'e'])).toEqual({
      next: ['a', 'd', 'c', 'e'],
      added: ['d', 'e'],
      removed: ['b'],
      reordered: false,
    });
  });

  it('sees a reorder of the songs in both lists', () => {
    const diff = diffTrackIds(['a', 'b', 'c'], ['c', 'a', 'b']);
    expect(diff).toMatchObject({ added: [], removed: [], reordered: true });
    expect(unchanged(diff)).toBe(false);
  });

  it('an insert or a removal alone is not a reorder', () => {
    expect(diffTrackIds(['a', 'b', 'c'], ['x', 'a', 'b', 'c']).reordered).toBe(false);
    expect(diffTrackIds(['a', 'b', 'c'], ['a', 'c']).reordered).toBe(false);
  });

  it('keeps a song listed twice once', () => {
    const diff = diffTrackIds(['a'], ['a', 'b', 'a', 'b']);
    expect(diff.next).toEqual(['a', 'b']);
    expect(diff.added).toEqual(['b']);
  });

  it('the same list is unchanged; an empty one removes everything', () => {
    expect(unchanged(diffTrackIds(['a', 'b'], ['a', 'b']))).toBe(true);
    expect(diffTrackIds(['a', 'b'], [])).toMatchObject({ next: [], removed: ['a', 'b'] });
  });
});

describe('reference counting', () => {
  const holders = [
    { key: 'p1', account: 'me', trackIds: ['a', 'b', 'c', 'c'] },
    { key: 'al1', account: 'me', trackIds: ['b'] },
    { key: 'song-c', account: 'me', trackIds: ['c'] },
    { key: 'p2', account: 'me', trackIds: ['d'] },
    { key: 'other', account: 'them', trackIds: ['a'] },
  ];

  it('counts each group once per song, per account', () => {
    expect(holdCounts(holders, 'me')).toEqual(
      new Map([
        ['a', 1],
        ['b', 2],
        ['c', 2],
        ['d', 1],
      ]),
    );
  });

  it('a song another kept playlist, an album or a download by hand holds stays', () => {
    // b is on an album, c was downloaded by hand; a is held only by another account's group.
    expect(releasedIds(holders, 'me', ['a', 'b', 'c'], 'p1')).toEqual(['a']);
  });

  it('a song two kept playlists share stays until both let it go', () => {
    const shared = [
      { key: 'p1', account: 'me', trackIds: ['x'] },
      { key: 'p2', account: 'me', trackIds: ['x'] },
    ];
    expect(releasedIds(shared, 'me', ['x'], 'p1')).toEqual([]);
    expect(releasedIds([shared[1]!], 'me', ['x'], 'p2')).toEqual(['x']);
  });
});

describe('kept playlist status', () => {
  const view = (patch: Partial<DownloadGroupView>): DownloadGroupView => ({
    group: {
      key: 'k',
      kind: 'playlist',
      id: 'p1',
      account: 'me',
      name: 'Road',
      trackIds: ['a', 'b', 'c'],
      addedAt: '2026-12-12T00:00:00.000Z',
      paused: false,
    },
    status: 'queued',
    done: 1,
    total: 3,
    progress: 1 / 3,
    bytes: 10,
    failure: null,
    failed: 0,
    ...patch,
  });
  const online = { offline: false, wifiAllowed: true };

  it('is synced when every song is on the device, whatever the network', () => {
    expect(
      keepStatus(view({ done: 3, status: 'done' }), { offline: true, wifiAllowed: false }),
    ).toEqual({ kind: 'synced' });
  });

  it('counts the songs left, and says why they wait', () => {
    expect(keepStatus(view({ status: 'downloading' }), online)).toEqual({
      kind: 'toDownload',
      count: 2,
    });
    expect(keepStatus(view({}), { offline: false, wifiAllowed: false })).toEqual({
      kind: 'waitingForWifi',
      count: 2,
    });
    expect(keepStatus(view({}), { offline: true, wifiAllowed: false })).toEqual({
      kind: 'offline',
      count: 2,
    });
    expect(keepStatus(view({ status: 'paused' }), online)).toEqual({ kind: 'paused', count: 2 });
    expect(keepStatus(view({ status: 'failed', failed: 1 }), online)).toEqual({
      kind: 'failed',
      count: 1,
    });
    expect(keepStatus(view({}), { ...online, full: true })).toEqual({ kind: 'full', count: 2 });
  });

  it('playlists follow the server; albums and songs do not', () => {
    expect(isKeptSynced('playlist')).toBe(true);
    expect(isKeptSynced('album')).toBe(false);
    expect(isKeptSynced('track')).toBe(false);
  });
});
