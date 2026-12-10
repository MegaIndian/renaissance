import type { Discover } from '@renaissance/core';
import { describe, expect, it } from 'vitest';

import { discoverJobs, prefetchPicks } from '../src/discover/jobs.js';
import type { DiscoverService } from '../src/discover/service.js';
import { createEventBus } from '../src/events/bus.js';
import { createRunner } from '../src/fetch/runner.js';
import type { JellyfinLibrary, LibraryMatch } from '../src/jellyfin/library.js';
import { silentLogger } from '../src/log.js';
import { fakeLidarr } from './fakes.js';
import { createRequestService, memoryStores, sahil } from './helpers.js';

const song = (title: string, artist: string) => ({ id: `dz:track:${title}`, title, artist });
const answer: Discover = {
  seeds: ['Calling My Phone'],
  songs: [
    { song: song('RAPSTAR', 'Polo G'), because: ['Calling My Phone'] },
    { song: song('Murder on My Mind', 'YNW Melly'), because: ['Calling My Phone'] },
  ],
  releases: [
    {
      album: 'New One',
      artist: 'Lil Tjay',
      date: '2026-11-28',
      song: song('Public Figure', 'Lil Tjay'),
    },
  ],
  chart: [song('Chart Song', 'Somebody')],
  generatedAt: '2026-12-05T12:00:00.000Z',
};

const DAY = 24 * 60 * 60_000;

function setup(
  opts: {
    found?: Record<string, LibraryMatch>;
    usage?: { played?: boolean; favourite?: boolean; inPlaylist?: boolean };
    usageFails?: boolean;
  } = {},
) {
  const stores = memoryStores();
  const bus = createEventBus();
  const queued: { id: string; background: boolean }[] = [];
  const refreshes: number[] = [];
  // The song is on the server only once it has been fetched.
  const shelf = { arrived: false };
  const library = {
    configured: true,
    find: async (input: { title: string }) =>
      shelf.arrived ? opts.found?.[input.title] : undefined,
    refresh: async () => (refreshes.push(1), true),
    usage: async () => {
      if (opts.usageFails) throw new Error('jellyfin down');
      return { played: false, favourite: false, inPlaylist: false, ...opts.usage };
    },
  } as unknown as JellyfinLibrary;
  // One clock for both: the weekly budget compares requests' createdAt with discoverJobs' now(),
  // so createdAt must come from the fake clock too. It used to be the real date, and the
  // 30-a-week test failed once the real date passed 2026-12-06T12:00Z (fake start + 8 - 7 days).
  let clock = Date.parse('2026-12-05T12:00:00Z');
  const requests = createRequestService({
    stores,
    library,
    bus,
    enqueue: (id, o) => queued.push({ id, background: !!o?.background }),
    now: () => clock,
  });
  const lidarr = fakeLidarr({ existingArtist: true });
  const jobs = discoverJobs({
    stores,
    bus,
    discover: () => ({}) as DiscoverService,
    requests,
    library,
    lidarr: lidarr.client,
    log: silentLogger,
    now: () => clock,
  });
  return {
    stores,
    jobs,
    queued,
    lidarr,
    refreshes,
    requests,
    shelf,
    advance: (ms: number) => (clock += ms),
  };
}

describe('Discover prefetch (F88)', () => {
  it('picks the best songs, then each new release, never the chart', () => {
    expect(prefetchPicks(answer).map((s) => s.title)).toEqual([
      'RAPSTAR',
      'Murder on My Mind',
      'Public Figure',
    ]);
    expect(prefetchPicks(answer, 2)).toHaveLength(2);
  });

  it('queues them in the background, tagged as Discover, and never asks twice', async () => {
    const t = setup();
    expect(await t.jobs.prefetch(sahil, answer)).toBe(3);
    expect(t.queued.every((q) => q.background)).toBe(true);
    const mine = t.stores.requests.listMine(sahil.id);
    expect(mine.map((r) => [r.title, r.origin])).toEqual([
      ['Public Figure', 'discover'],
      ['Murder on My Mind', 'discover'],
      ['RAPSTAR', 'discover'],
    ]);
    expect(await t.jobs.prefetch(sahil, answer)).toBe(0);
  });

  it('fetches at most 30 songs a week however often the answer changes', async () => {
    const t = setup();
    const batch = (n: number): Discover => ({
      ...answer,
      releases: [],
      songs: Array.from({ length: 15 }, (_, i) => ({
        song: song(`Song ${n}-${i}`, `Artist ${n}-${i}`),
        because: ['Calling My Phone'],
      })),
    });
    expect(await t.jobs.prefetch(sahil, batch(1))).toBe(15);
    expect(await t.jobs.prefetch(sahil, batch(2))).toBe(15);
    expect(await t.jobs.prefetch(sahil, batch(3))).toBe(0);
    t.advance(8 * DAY);
    expect(await t.jobs.prefetch(sahil, batch(4))).toBe(15);
  });

  it('makes a background song a person’s own ask when they add it, ahead of the rest', async () => {
    const t = setup();
    await t.jobs.prefetch(sahil, answer);
    const result = await t.requests.create(sahil, {
      kind: 'track',
      title: 'RAPSTAR',
      artist: 'Polo G',
    });
    expect(result.kind).toBe('duplicate');
    const rapstar = t.stores.requests.listMine(sahil.id).find((r) => r.title === 'RAPSTAR')!;
    expect(rapstar.origin).toBeUndefined();
  });
});

describe('the runner', () => {
  it('runs a person’s ask before waiting background songs', async () => {
    const stores = memoryStores();
    const order: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const runner = createRunner({
      pipeline: {
        run: async (id: string) => {
          order.push(id);
          if (id === 'bg1') await gate;
          return undefined;
        },
        dueRetries: () => [],
        pollAlbums: async () => undefined,
      } as never,
      stores,
      bus: createEventBus(),
      log: silentLogger,
    });
    runner.enqueue('bg1', { background: true });
    runner.enqueue('bg2', { background: true });
    runner.enqueue('bg3', { background: true });
    runner.enqueue('mine');
    runner.promote('bg3');
    release();
    await runner.idle();
    expect(order).toEqual(['bg1', 'mine', 'bg3', 'bg2']);
  });
});

describe('Discover clean-up (F88, 14 days)', () => {
  const rapstar: LibraryMatch = {
    item: {
      Id: 'jf1',
      Name: 'RAPSTAR',
      Type: 'Audio',
      Path: '/files/media/music/Polo G/01 - RAPSTAR.mp3',
    },
    hit: { id: 'jf1', kind: 'track', title: 'RAPSTAR', artist: 'Polo G' },
  };

  async function readySong(t: ReturnType<typeof setup>) {
    await t.jobs.prefetch(sahil, { ...answer, songs: [answer.songs[0]!], releases: [] });
    const r = t.stores.requests.listByOrigin('discover')[0]!;
    t.stores.requests.update(
      r.id,
      { status: 'ready', detail: 'Imported' },
      new Date('2026-12-05T12:00:00Z'),
    );
    t.shelf.arrived = true;
    return r;
  }

  it('leaves a song alone for 14 days, then deletes it through Lidarr when nobody used it', async () => {
    const t = setup({ found: { RAPSTAR: rapstar } });
    const artist = (await t.lidarr.client.artists())[0]!;
    artist.artistName = 'Polo G';
    t.lidarr.trackFiles.push(
      { id: 77, path: '/files/media/music/Polo G/01 - RAPSTAR.mp3' },
      { id: 78, path: '/files/media/music/Polo G/02 - Other.mp3' },
    );
    const r = await readySong(t);
    t.advance(13 * DAY);
    expect(await t.jobs.cleanup()).toEqual({ kept: 0, removed: 0 });
    t.advance(2 * DAY);
    expect(await t.jobs.cleanup()).toEqual({ kept: 0, removed: 1 });
    expect(t.lidarr.deletedFiles).toEqual([77]);
    expect(t.stores.requests.get(r.id)).toMatchObject({ status: 'cancelled' });
    expect(t.refreshes).toHaveLength(1);
    // Never fetched again by Discover.
    expect(await t.jobs.prefetch(sahil, answer)).toBe(2);
  });

  it('keeps a song someone played, and keeps it whenever anything is in doubt', async () => {
    const played = setup({ found: { RAPSTAR: rapstar }, usage: { played: true } });
    const r = await readySong(played);
    played.advance(15 * DAY);
    expect(await played.jobs.cleanup()).toEqual({ kept: 1, removed: 0 });
    expect(played.stores.requests.get(r.id)?.origin).toBe('discover-kept');
    expect(played.lidarr.deletedFiles).toEqual([]);

    const down = setup({ found: { RAPSTAR: rapstar }, usageFails: true });
    await readySong(down);
    down.advance(15 * DAY);
    expect(await down.jobs.cleanup()).toEqual({ kept: 0, removed: 0 });
    expect(down.lidarr.deletedFiles).toEqual([]);

    // The file is not in Lidarr exactly once: nothing is deleted.
    const unplaced = setup({ found: { RAPSTAR: rapstar } });
    await readySong(unplaced);
    unplaced.advance(15 * DAY);
    expect(await unplaced.jobs.cleanup()).toEqual({ kept: 0, removed: 0 });
    expect(unplaced.lidarr.deletedFiles).toEqual([]);
  });
});
