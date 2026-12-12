import { describe, expect, it } from 'vitest';

import type { CareRecord } from '@renaissance/core/care';

import { staticAuthenticator } from '../src/auth/authenticator.js';
import type { DeezerClient } from '../src/catalogue/deezer.js';
import type { MusicBrainzClient } from '../src/catalogue/musicbrainz.js';
import { HIDDEN_TAG, careJellyfin, toCareAlbum, toCareSong } from '../src/care/jellyfin.js';
import { WEEK_MS, careService, currentValue, withChange } from '../src/care/service.js';
import { loadConfig } from '../src/config.js';
import { createStores } from '../src/db/index.js';
import { recordingLogger } from '../src/log.js';
import { STANDIN_KEY, STANDIN_URL, careStandin, seededLibrary } from './care-standin.js';
import type { StandinSong } from './care-standin.js';
import { buildApp, memoryStores, mom, sahil } from './helpers.js';

const albums = [
  { id: 'al-sasha', title: 'I Am... Sasha Fierce', albumArtist: 'Beyoncé' },
  { id: 'al-lem', title: 'Lemonade', albumArtist: 'Beyoncé' },
  { id: 'al-lem2', title: 'Lemonade', albumArtist: 'Beyonce feat. Jack White' },
  { id: 'al-21', title: '21', albumArtist: 'Adele', cover: false },
  { id: 'al-25', title: '25', albumArtist: 'Adele' },
];

/** MusicBrainz as the care lookups use it: 21 is from 2011, "Hello" is Adele's, nothing else. */
function fakeMusicBrainz(
  over: Partial<Record<'groups' | 'recordings' | 'release', () => unknown>> = {},
) {
  const calls: string[] = [];
  const mb = {
    async searchReleaseGroups(query: string) {
      calls.push(`rg ${query}`);
      if (over.groups) return over.groups();
      return query.includes('21')
        ? [
            {
              id: 'rg-21',
              title: '21',
              'first-release-date': '2011-01-24',
              'artist-credit': [{ name: 'Adele', artist: { id: 'a', name: 'Adele' } }],
            },
          ]
        : [];
    },
    async searchRecordings(query: string) {
      calls.push(`rec ${query}`);
      if (over.recordings) return over.recordings();
      return [];
    },
    async release(id: string) {
      calls.push(`release ${id}`);
      if (over.release) return over.release();
      return { id, title: 'x', media: [] };
    },
  };
  return { mb: mb as unknown as MusicBrainzClient, calls };
}

function fakeDeezer(
  cover: string | undefined = 'https://cdn-images.dzcdn.net/images/cover/21/500x500.jpg',
) {
  const calls: string[] = [];
  const dz = {
    async searchAlbums(q: string) {
      calls.push(q);
      return cover
        ? [{ id: 1, title: '21', artist: { id: 2, name: 'Adele' }, cover_big: cover }]
        : [];
    },
  };
  return { dz: dz as unknown as DeezerClient, calls };
}

function setup(
  options: {
    songs?: StandinSong[];
    albums?: typeof albums;
    dryRun?: boolean;
    now?: () => Date;
    mb?: MusicBrainzClient;
    maxLookups?: number;
  } = {},
) {
  const standin = careStandin({
    songs: options.songs ?? seededLibrary(),
    albums: options.albums ?? albums,
  });
  const stores = createStores(':memory:');
  const log = recordingLogger();
  const jellyfin = careJellyfin({
    url: STANDIN_URL,
    apiKey: STANDIN_KEY,
    fetch: standin.fetch,
    dryRun: options.dryRun ?? false,
    log,
  });
  const { mb, calls: mbCalls } = options.mb
    ? { mb: options.mb, calls: [] as string[] }
    : fakeMusicBrainz();
  const { dz, calls: dzCalls } = fakeDeezer();
  const care = careService({
    store: stores.care,
    jellyfin,
    musicBrainz: mb,
    deezer: dz,
    cache: stores.cache,
    log,
    ...(options.now ? { now: options.now } : {}),
    ...(options.maxLookups !== undefined ? { maxLookups: options.maxLookups } : {}),
  });
  const byKind = (kind: CareRecord['kind']) => care.list().filter((f) => f.kind === kind);
  return { standin, stores, care, byKind, mbCalls, dzCalls, log };
}

describe('library care scan', () => {
  it('finds every seeded problem with a proposal from the library, the file names, MusicBrainz and Deezer', async () => {
    const { care, byKind, mbCalls, dzCalls } = setup();
    await care.run('Sahil');
    const kinds = care
      .list()
      .map((f) => f.kind)
      .sort();
    expect(kinds).toEqual([
      'duplicate-song',
      'missing-cover',
      'missing-track',
      'missing-year',
      'split-album',
      'unknown-artist',
    ]);
    expect(byKind('duplicate-song')[0]?.fix).toEqual({
      kind: 'hide',
      keep: 'dup-flac',
      hide: ['dup-mp3'],
    });
    expect(byKind('split-album')[0]).toMatchObject({ title: 'Lemonade', differs: ['albumArtist'] });
    expect(byKind('missing-year')[0]).toMatchObject({ source: 'musicbrainz' });
    expect(byKind('missing-year')[0]?.fix).toEqual({
      kind: 'tags',
      changes: [
        { itemId: 'ny-1', field: 'year', from: null, to: 2011 },
        { itemId: 'ny-2', field: 'year', from: null, to: 2011 },
      ],
    });
    expect(byKind('missing-track')[0]).toMatchObject({ source: 'path' });
    expect(byKind('unknown-artist')[0]).toMatchObject({ source: 'path', artist: 'Adele' });
    expect(byKind('missing-cover')[0]).toMatchObject({
      source: 'deezer',
      fix: {
        kind: 'cover',
        albumId: 'al-21',
        imageUrl: 'https://cdn-images.dzcdn.net/images/cover/21/500x500.jpg',
      },
    });
    expect(care.list().every((f) => f.status === 'open')).toBe(true);
    expect(mbCalls.some((c) => c.startsWith('rg '))).toBe(true);
    expect(dzCalls).toEqual(['Adele 21']);
    expect(care.status()).toMatchObject({ running: false, songs: 11 });
    expect(care.log()[0]).toMatchObject({ action: 'scan', who: 'Sahil', count: 6 });
  });

  it('remembers lookups, so a second scan asks MusicBrainz and Deezer nothing new', async () => {
    const { care, mbCalls, dzCalls } = setup();
    await care.run();
    const mb = mbCalls.length;
    await care.run();
    expect(mbCalls.length).toBe(mb);
    expect(dzCalls).toHaveLength(1);
  });

  it('keeps the library’s answer when MusicBrainz is busy, and asks again next time', async () => {
    let busy = true;
    const { mb } = fakeMusicBrainz({
      groups: () => {
        if (busy) throw new Error('musicbrainz answered 503');
        return [
          {
            id: 'x',
            title: '21',
            'first-release-date': '2011',
            'artist-credit': [{ name: 'Adele', artist: { id: 'a', name: 'Adele' } }],
          },
        ];
      },
    });
    const { care, byKind } = setup({ mb });
    await care.run();
    expect(byKind('missing-year')[0]).toMatchObject({ need: 'year', fix: null });
    busy = false;
    await care.run();
    expect(byKind('missing-year')[0]).toMatchObject({ source: 'musicbrainz' });
  });

  it('proposes an artist and track numbers from MusicBrainz when the files do not say', async () => {
    const songs: StandinSong[] = [
      { id: 'who', title: 'Someone Like You', artists: [], seconds: 285, path: '/m/track.mp3' },
      ...[1, 2].map((n) => ({
        id: `rt-${n}`,
        title: `Song ${n}`,
        artists: ['Adele'],
        albumArtist: 'Adele',
        album: '19',
        albumId: 'al-19',
        year: 2008,
        seconds: 100 + n * 20,
        releaseId: '0f0e0d0c-0b0a-4909-8807-060504030201',
        path: `/m/song${n}.mp3`,
      })),
    ];
    const { mb } = fakeMusicBrainz({
      recordings: () => [
        {
          id: 'r',
          title: 'Someone Like You',
          length: 285_400,
          'artist-credit': [{ name: 'Adele', artist: { id: 'a', name: 'Adele' } }],
        },
      ],
      release: () => ({
        id: 'rel',
        title: '19',
        media: [
          {
            tracks: [
              { id: 't1', number: '1', title: 'Song 1' },
              { id: 't2', number: '2', title: 'Song 2' },
            ],
          },
        ],
      }),
    });
    const { care, byKind } = setup({ songs, mb });
    await care.run();
    expect(byKind('unknown-artist')[0]).toMatchObject({
      source: 'musicbrainz',
      artist: 'Adele',
      fix: { kind: 'tags', changes: [{ itemId: 'who', field: 'artist', from: null, to: 'Adele' }] },
    });
    const tracks = byKind('missing-track')[0];
    expect(tracks?.source).toBe('musicbrainz');
    expect(tracks?.need).toBeUndefined();
    expect(tracks?.fix?.kind === 'tags' && tracks.fix.changes.map((c) => c.to)).toEqual([1, 2]);
  });

  it('marks a scan that could not read Jellyfin as failed, in the log too', async () => {
    const { care, standin } = setup();
    standin.setDown(true);
    await care.run('Sahil');
    expect(care.status()).toMatchObject({ running: false, failed: true });
    expect(care.log()[0]).toMatchObject({ action: 'failed' });
  });

  it('drops an open finding fixed outside the app, keeps ignored and applied ones', async () => {
    const { care, byKind, standin } = setup();
    await care.run();
    const year = byKind('missing-year')[0]!;
    const unknown = byKind('unknown-artist')[0]!;
    const cover = byKind('missing-cover')[0]!;
    care.ignore(unknown.id, 'Sahil');
    await care.apply(cover.id, 'Sahil');
    // Someone sets the year in Jellyfin's own editor.
    standin.edit('ny-1', { ProductionYear: 2011 });
    standin.edit('ny-2', { ProductionYear: 2011 });
    await care.run();
    expect(care.list().find((f) => f.id === year.id)).toBeUndefined();
    expect(care.list().find((f) => f.id === unknown.id)?.status).toBe('ignored');
    expect(care.list().find((f) => f.id === cover.id)?.status).toBe('applied');
  });

  it('runs weekly: when there was no scan, not again within the week, again after it', async () => {
    let at = new Date('2026-12-01T00:00:00Z');
    const { care, mbCalls } = setup({ now: () => at });
    await care.tick();
    expect(care.log().filter((l) => l.action === 'scan')).toHaveLength(1);
    at = new Date(at.getTime() + WEEK_MS - 60_000);
    await care.tick();
    expect(care.log().filter((l) => l.action === 'scan')).toHaveLength(1);
    at = new Date(at.getTime() + 120_000);
    await care.tick();
    expect(care.log().filter((l) => l.action === 'scan')).toHaveLength(2);
    expect(mbCalls.length).toBeGreaterThan(0);
  });

  it('one scan at a time: a second call shares the running one', async () => {
    const { care } = setup();
    const a = care.run();
    const b = care.run();
    expect(care.status().running).toBe(true);
    await Promise.all([a, b]);
    expect(care.log().filter((l) => l.action === 'scan')).toHaveLength(1);
  });
});

describe('apply and undo against the stand-in Jellyfin', () => {
  it('applies a split album’s tags through the item update, and Undo puts every field back', async () => {
    const { care, byKind, standin } = setup();
    await care.run();
    const split = byKind('split-album')[0]!;
    const before = structuredClone(standin.items.get('lem-4'));
    const applied = await care.apply(split.id, 'Sahil');
    expect(applied).toMatchObject({ status: 'applied', appliedBy: 'Sahil' });
    const after = standin.items.get('lem-4')!;
    expect(after.AlbumArtist).toBe('Beyoncé');
    expect(after.AlbumArtists).toEqual([{ Name: 'Beyoncé' }]);
    // Everything else the update sent back is what Jellyfin had.
    expect(after.Genres).toEqual(['Pop']);
    expect(after.Artists).toEqual(['Beyoncé']);
    expect(standin.writes.map((w) => `${w.method} ${w.path}`)).toEqual(['POST /Items/lem-4']);

    const undone = await care.undo(split.id, 'Sahil');
    expect(undone.status).toBe('open');
    expect(standin.items.get('lem-4')).toEqual(before);
    expect(
      care
        .log()
        .slice(0, 2)
        .map((l) => l.action),
    ).toEqual(['undo', 'apply']);
    expect(care.log()[1]).toMatchObject({ kind: 'split-album', title: 'Lemonade', count: 1 });
  });

  it('a locked item stays locked, with its forced sort name, after an apply and after an undo', async () => {
    const { care, byKind, standin } = setup();
    const lock = { LockData: true, LockedFields: ['Name'], ForcedSortName: 'Lemonade 04' };
    standin.edit('lem-4', lock);
    standin.edit('dup-mp3', lock);
    await care.run();
    const split = byKind('split-album')[0]!;
    const duplicate = byKind('duplicate-song')[0]!;
    await care.apply(split.id, 'Sahil');
    await care.apply(duplicate.id, 'Sahil');
    expect(standin.items.get('lem-4')).toMatchObject({ AlbumArtist: 'Beyoncé', ...lock });
    expect(standin.items.get('dup-mp3')).toMatchObject({ Tags: [HIDDEN_TAG], ...lock });
    // Every update sent the lock back, because the read asked for `Settings`.
    const updates = standin.writes.filter((w) => /^\/Items\/[^/]+$/.test(w.path));
    expect(updates).toHaveLength(2);
    for (const w of updates) expect(w.body).toMatchObject(lock);

    await care.undo(split.id, 'Sahil');
    await care.undo(duplicate.id, 'Sahil');
    expect(standin.items.get('lem-4')).toMatchObject({
      AlbumArtist: 'Beyonce feat. Jack White',
      ...lock,
    });
    expect(standin.items.get('dup-mp3')).toMatchObject({ Tags: [], ...lock });
  });

  it('writes track and disc numbers and years, and an unknown artist through ArtistItems', async () => {
    const { care, byKind, standin } = setup();
    await care.run();
    await care.apply(byKind('missing-track')[0]!.id, 'Sahil');
    expect(standin.items.get('nt-1')?.IndexNumber).toBe(1);
    expect(standin.items.get('nt-2')?.IndexNumber).toBe(2);
    await care.apply(byKind('missing-year')[0]!.id, 'Sahil');
    expect(standin.items.get('ny-1')?.ProductionYear).toBe(2011);
    await care.apply(byKind('unknown-artist')[0]!.id, 'Sahil');
    expect(standin.items.get('unk')?.Artists).toEqual(['Adele']);
    // Undo clears what was missing again.
    await care.undo(byKind('missing-year')[0]!.id, 'Sahil');
    expect(standin.items.get('ny-1')?.ProductionYear).toBeNull();
    await care.undo(byKind('unknown-artist')[0]!.id, 'Sahil');
    expect(standin.items.get('unk')?.Artists).toEqual(['Unknown Artist']);
  });

  it('hides the extra copy with a tag every user blocks, never deleting it, and Undo shows it again', async () => {
    const { care, byKind, standin } = setup();
    await care.run();
    const dup = byKind('duplicate-song')[0]!;
    expect(dup.items.map((i) => i.path)).toEqual([
      '/music/Beyoncé/I Am... Sasha Fierce/01 - Halo.flac',
      '/music/Downloads/Beyoncé - Halo.mp3',
    ]);
    await care.apply(dup.id, 'Sahil');
    expect(standin.items.get('dup-mp3')?.Tags).toEqual([HIDDEN_TAG]);
    expect(standin.items.get('dup-flac')?.Tags).toEqual([]);
    expect(standin.items.has('dup-mp3')).toBe(true);
    expect(standin.users.every((u) => u.Policy.BlockedTags.includes(HIDDEN_TAG))).toBe(true);
    expect(standin.users[0]?.Policy.AuthenticationProviderId).toBe('Default');
    expect(standin.writes.some((w) => w.method === 'DELETE')).toBe(false);

    // The hidden copy is settled: the next scan does not count it.
    await care.run();
    expect(care.list().find((f) => f.id === dup.id)?.status).toBe('applied');
    expect(byKind('duplicate-song')).toHaveLength(1);

    // A second hide does not write the policies again.
    const policyWrites = standin.writes.filter((w) => w.path.endsWith('/Policy')).length;
    await care.undo(dup.id, 'Sahil');
    expect(standin.items.get('dup-mp3')?.Tags).toEqual([]);
    await care.apply(dup.id, 'Sahil');
    expect(standin.writes.filter((w) => w.path.endsWith('/Policy')).length).toBe(policyWrites);
  });

  it('downloads a cover through Jellyfin, and Undo removes it', async () => {
    const { care, byKind, standin } = setup();
    await care.run();
    const cover = byKind('missing-cover')[0]!;
    await care.apply(cover.id, 'Sahil');
    expect(standin.items.get('al-21')?.ImageTags?.['Primary']).toBe('downloaded');
    const download = standin.writes.find((w) => w.path === '/Items/al-21/RemoteImages/Download');
    expect(download).toBeDefined();
    await care.undo(cover.id, 'Sahil');
    expect(standin.items.get('al-21')?.ImageTags?.['Primary']).toBeUndefined();
  });

  it('refuses a fix when the server no longer reads as the scan saw it, writing nothing', async () => {
    const { care, byKind, standin } = setup();
    await care.run();
    const split = byKind('split-album')[0]!;
    standin.edit('lem-4', { AlbumArtist: 'Someone', AlbumArtists: [{ Name: 'Someone' }] });
    await expect(care.apply(split.id, 'Sahil')).rejects.toMatchObject({ code: 'stale' });
    expect(standin.writes).toEqual([]);
    expect(care.list().find((f) => f.id === split.id)?.status).toBe('open');
  });

  it('refuses a cover when the album has one by now', async () => {
    const { care, byKind, standin } = setup();
    await care.run();
    standin.edit('al-21', { ImageTags: { Primary: 'someone' } });
    await expect(care.apply(byKind('missing-cover')[0]!.id, 'Sahil')).rejects.toMatchObject({
      code: 'stale',
    });
  });

  it('refuses an Undo that would overwrite a later edit', async () => {
    const { care, byKind, standin } = setup();
    await care.run();
    const split = byKind('split-album')[0]!;
    await care.apply(split.id, 'Sahil');
    standin.edit('lem-4', { AlbumArtist: 'Edited', AlbumArtists: [{ Name: 'Edited' }] });
    await expect(care.undo(split.id, 'Sahil')).rejects.toMatchObject({ code: 'changed' });
    expect(standin.items.get('lem-4')?.AlbumArtist).toBe('Edited');
  });

  it('puts back the songs already written when a later one fails', async () => {
    const { care, byKind, standin } = setup();
    await care.run();
    const year = byKind('missing-year')[0]!;
    standin.failNext.add('ny-2');
    await expect(care.apply(year.id, 'Sahil')).rejects.toThrow();
    expect(standin.items.get('ny-1')?.ProductionYear).toBeNull();
    expect(care.list().find((f) => f.id === year.id)?.status).toBe('open');
  });

  it('ignore and show again; an applied fix cannot be ignored, an open one cannot be undone', async () => {
    const { care, byKind } = setup();
    await care.run();
    const dup = byKind('duplicate-song')[0]!;
    expect(care.ignore(dup.id, 'Sahil').status).toBe('ignored');
    await expect(care.apply(dup.id, 'Sahil')).rejects.toMatchObject({ code: 'not_open' });
    expect(care.restore(dup.id, 'Sahil').status).toBe('open');
    expect(() => care.restore(dup.id, 'Sahil')).toThrow(
      expect.objectContaining({ code: 'not_ignored' }),
    );
    await expect(care.undo(dup.id, 'Sahil')).rejects.toMatchObject({ code: 'not_applied' });
    await care.apply(dup.id, 'Sahil');
    expect(() => care.ignore(dup.id, 'Sahil')).toThrow(
      expect.objectContaining({ code: 'not_open' }),
    );
    expect(
      care
        .log()
        .map((l) => l.action)
        .slice(0, 3),
    ).toEqual(['apply', 'restore', 'ignore']);
  });

  it('a finding without a proposal cannot be applied', async () => {
    const { care } = setup({
      songs: [{ id: 'x', title: 'Mystery', artists: [], seconds: 100, path: '/m/x.mp3' }],
      albums: [],
    });
    await care.run();
    const [f] = care.list();
    expect(f?.fix).toBeNull();
    await expect(care.apply(f!.id, 'Sahil')).rejects.toMatchObject({ code: 'no_fix' });
  });

  it('a dry run logs the writes and makes none', async () => {
    const { care, byKind, standin, log } = setup({ dryRun: true });
    await care.run();
    await care.apply(byKind('split-album')[0]!.id, 'Sahil');
    expect(standin.writes).toEqual([]);
    expect(log.lines.some((l) => l.includes('library care would write'))).toBe(true);
  });
});

describe('review fixes', () => {
  it('spends the lookup budget on what is not cached, so later findings get theirs next scan', async () => {
    const { care, byKind } = setup({ maxLookups: 1 });
    await care.run();
    // Year (MusicBrainz) first, cover (Deezer) waits.
    expect(byKind('missing-year')[0]?.source).toBe('musicbrainz');
    expect(byKind('missing-cover')[0]?.fix).toBeNull();
    await care.run();
    expect(byKind('missing-cover')[0]?.source).toBe('deezer');
  });

  it('blocks the tag before tagging, so a policy failure leaves no copy tagged', async () => {
    const { care, byKind, standin } = setup();
    await care.run();
    standin.setDown(true);
    await expect(care.apply(byKind('duplicate-song')[0]!.id, 'Sahil')).rejects.toThrow();
    standin.setDown(false);
    expect(standin.items.get('dup-mp3')?.Tags).toEqual([]);
  });

  it('a scan blocks the hidden tag for users added after a hide', async () => {
    const { care, byKind, standin } = setup();
    await care.run();
    await care.apply(byKind('duplicate-song')[0]!.id, 'Sahil');
    standin.users.push({
      Id: 'user-new',
      Name: 'new',
      Policy: {
        IsAdministrator: false,
        BlockedTags: [],
        AuthenticationProviderId: 'Default',
        PasswordResetProviderId: 'Default',
      },
    });
    await care.run();
    expect(standin.users.at(-1)?.Policy.BlockedTags).toEqual([HIDDEN_TAG]);
  });

  it('Undo leaves a cover someone set after the fix', async () => {
    const { care, byKind, standin } = setup();
    await care.run();
    const cover = byKind('missing-cover')[0]!;
    await care.apply(cover.id, 'Sahil');
    standin.edit('al-21', { ImageTags: { Primary: 'their-own' } });
    await expect(care.undo(cover.id, 'Sahil')).rejects.toMatchObject({ code: 'changed' });
    expect(standin.items.get('al-21')?.ImageTags?.['Primary']).toBe('their-own');
  });

  it('refuses a stored cover that is not on Deezer’s image host', async () => {
    const { care, byKind, stores } = setup();
    await care.run();
    const cover = byKind('missing-cover')[0]!;
    stores.care.merge([
      { ...cover, fix: { kind: 'cover', albumId: 'al-21', imageUrl: 'https://10.0.0.1/x.jpg' } },
    ]);
    await expect(care.apply(cover.id, 'Sahil')).rejects.toMatchObject({ code: 'no_fix' });
  });

  it('remembers the last scan’s time across a restart, and takes a fractional log limit', async () => {
    const { care, stores, standin } = setup();
    await care.run();
    const again = careService({
      store: stores.care,
      jellyfin: careJellyfin({ url: STANDIN_URL, apiKey: STANDIN_KEY, fetch: standin.fetch }),
      musicBrainz: fakeMusicBrainz().mb,
      deezer: fakeDeezer().dz,
      cache: stores.cache,
    });
    expect(again.status().finishedAt).toBeDefined();
    expect(again.log(1.5)).toHaveLength(1);
  });
});

describe('Jellyfin mapping', () => {
  it('reads codec, bitrate, ids and the hidden tag from an item', () => {
    const song = toCareSong({
      Id: 'i',
      Name: 'Halo',
      ArtistItems: [{ Name: 'Beyoncé' }],
      AlbumArtists: [{ Name: 'Beyoncé' }],
      Album: 'A',
      AlbumId: 'a',
      ProductionYear: 2008,
      IndexNumber: 3,
      ParentIndexNumber: 1,
      RunTimeTicks: 2_610_000_000,
      ProviderIds: { MusicBrainzTrack: 'rec', MusicBrainzAlbum: 'rel' },
      Tags: [HIDDEN_TAG],
      MediaSources: [
        {
          Container: 'flac',
          Bitrate: 900_000,
          MediaStreams: [{ Type: 'Audio', Codec: 'FLAC', SampleRate: 96_000, BitDepth: 24 }],
        },
      ],
    });
    expect(song).toEqual({
      id: 'i',
      title: 'Halo',
      artists: ['Beyoncé'],
      albumArtist: 'Beyoncé',
      album: 'A',
      albumId: 'a',
      year: 2008,
      track: 3,
      disc: 1,
      duration: 261,
      codec: 'flac',
      bitrate: 900_000,
      sampleRate: 96_000,
      bitDepth: 24,
      recordingId: 'rec',
      releaseId: 'rel',
      hidden: true,
    });
    expect(toCareSong({ Id: 'b', Name: 'Bare' })).toEqual({
      id: 'b',
      title: 'Bare',
      artists: [],
      hidden: false,
    });
    expect(toCareAlbum({ Id: 'a', Name: 'A', ImageTags: {} })).toEqual({
      id: 'a',
      title: 'A',
      hasCover: false,
    });
  });

  it('changes one artist in place, keeping the others and their ids', () => {
    const dto = {
      Id: 'i',
      Name: 'x',
      Artists: ['Beyonce', 'JAY-Z'],
      ArtistItems: [
        { Name: 'Beyonce', Id: '1' },
        { Name: 'JAY-Z', Id: '2' },
      ],
    };
    const next = withChange(dto, { itemId: 'i', field: 'artist', from: 'Beyonce', to: 'Beyoncé' });
    expect(next.Artists).toEqual(['Beyoncé', 'JAY-Z']);
    expect(next.ArtistItems).toEqual([{ Name: 'Beyoncé' }, { Name: 'JAY-Z', Id: '2' }]);
    expect(currentValue(next, 'artist')).toBe('Beyoncé');
    expect(
      withChange(dto, { itemId: 'i', field: 'disc', from: null, to: 2 }).ParentIndexNumber,
    ).toBe(2);
    expect(withChange(dto, { itemId: 'i', field: 'album', from: null, to: 'A' }).Album).toBe('A');
  });

  it('pages through a large library', async () => {
    const songs = Array.from({ length: 1_203 }, (_, i) => ({
      id: `s${i}`,
      title: `Song ${i}`,
      artists: ['A'],
      seconds: 100 + i * 3,
    }));
    const standin = careStandin({ songs });
    const jf = careJellyfin({ url: STANDIN_URL, apiKey: STANDIN_KEY, fetch: standin.fetch });
    expect(await jf.songs()).toHaveLength(1_203);
    expect(careJellyfin({ url: undefined, apiKey: 'k' }).configured).toBe(false);
  });
});

describe('/care routes', () => {
  const authenticator = staticAuthenticator({ 'tok-sahil': sahil, 'tok-mom': mom });
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  async function build(env: Record<string, string> = {}) {
    const standin = careStandin({ songs: seededLibrary(), albums });
    const stores = memoryStores();
    const app = await buildApp({
      config: loadConfig({
        RENAISSANCE_HUB_DB: ':memory:',
        JELLYFIN_URL: STANDIN_URL,
        JELLYFIN_API_KEY: STANDIN_KEY,
        ...env,
      }),
      stores,
      authenticator,
      careJellyfin: careJellyfin({ url: STANDIN_URL, apiKey: STANDIN_KEY, fetch: standin.fetch }),
      musicBrainz: fakeMusicBrainz().mb,
      deezer: fakeDeezer().dz,
      startRunner: false,
      tagTickMs: 0,
      discoverTickMs: 0,
      careTickMs: 0,
    });
    await app.ready();
    return { app, standin, stores };
  }

  async function scanned() {
    const built = await build();
    const res = await built.app.inject({
      method: 'POST',
      url: '/care/scan',
      headers: auth('tok-sahil'),
    });
    expect(res.statusCode).toBe(202);
    for (let i = 0; i < 100; i++) {
      const s = await built.app.inject({ url: '/care/summary', headers: auth('tok-sahil') });
      if (!s.json<{ scan: { running: boolean } }>().scan.running) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    return built;
  }

  it('answers 403 to a member and 401 to no one on every route', async () => {
    const { app } = await build();
    const routes: [string, string][] = [
      ['GET', '/care'],
      ['GET', '/care/summary'],
      ['GET', '/care/log'],
      ['POST', '/care/scan'],
      ['POST', '/care/findings/split-album-0000abcd/apply'],
      ['POST', '/care/findings/split-album-0000abcd/undo'],
      ['POST', '/care/findings/split-album-0000abcd/ignore'],
      ['POST', '/care/findings/split-album-0000abcd/restore'],
    ];
    for (const [method, url] of routes) {
      const member = await app.inject({ method: method as 'GET', url, headers: auth('tok-mom') });
      expect(member.statusCode, `${method} ${url}`).toBe(403);
      const none = await app.inject({ method: method as 'GET', url });
      expect(none.statusCode, `${method} ${url}`).toBe(401);
    }
    await app.close();
  });

  it('scans on demand, lists findings, applies, undoes, ignores and logs for an admin', async () => {
    const { app, standin } = await scanned();
    const body = (await app.inject({ url: '/care', headers: auth('tok-sahil') })).json<{
      findings: CareRecord[];
      scan: { running: boolean; songs: number };
    }>();
    expect(body.scan).toMatchObject({ running: false, songs: 11 });
    expect(body.findings).toHaveLength(6);
    const summary = (await app.inject({ url: '/care/summary', headers: auth('tok-sahil') })).json();
    expect(summary).toMatchObject({ open: 6 });

    const split = body.findings.find((f) => f.kind === 'split-album')!;
    const applied = await app.inject({
      method: 'POST',
      url: `/care/findings/${split.id}/apply`,
      headers: auth('tok-sahil'),
    });
    expect(applied.statusCode).toBe(200);
    expect(applied.json()).toMatchObject({ status: 'applied', appliedBy: 'Sahil' });
    expect(standin.items.get('lem-4')?.AlbumArtist).toBe('Beyoncé');
    const again = await app.inject({
      method: 'POST',
      url: `/care/findings/${split.id}/apply`,
      headers: auth('tok-sahil'),
    });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: 'not_open' });

    const undone = await app.inject({
      method: 'POST',
      url: `/care/findings/${split.id}/undo`,
      headers: auth('tok-sahil'),
    });
    expect(undone.json()).toMatchObject({ status: 'open' });
    expect(standin.items.get('lem-4')?.AlbumArtist).toBe('Beyonce feat. Jack White');

    const ignored = await app.inject({
      method: 'POST',
      url: `/care/findings/${split.id}/ignore`,
      headers: auth('tok-sahil'),
    });
    expect(ignored.json()).toMatchObject({ status: 'ignored' });
    const restored = await app.inject({
      method: 'POST',
      url: `/care/findings/${split.id}/restore`,
      headers: auth('tok-sahil'),
    });
    expect(restored.json()).toMatchObject({ status: 'open' });

    const log = (await app.inject({ url: '/care/log?limit=10', headers: auth('tok-sahil') })).json<
      { action: string }[]
    >();
    expect(log.map((l) => l.action)).toEqual(['restore', 'ignore', 'undo', 'apply', 'scan']);
    await app.close();
  });

  it('answers 404 for an unknown or malformed finding id, 409 when stale', async () => {
    const { app, standin } = await scanned();
    for (const id of ['split-album-ffffffff', 'nope', '..%2F..%2Fetc']) {
      const res = await app.inject({
        method: 'POST',
        url: `/care/findings/${id}/apply`,
        headers: auth('tok-sahil'),
      });
      expect(res.statusCode, id).toBe(404);
    }
    const body = (await app.inject({ url: '/care', headers: auth('tok-sahil') })).json<{
      findings: CareRecord[];
    }>();
    const year = body.findings.find((f) => f.kind === 'missing-year')!;
    standin.edit('ny-1', { ProductionYear: 1999 });
    const res = await app.inject({
      method: 'POST',
      url: `/care/findings/${year.id}/apply`,
      headers: auth('tok-sahil'),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'stale' });
    await app.close();
  });

  it('a hub with no Jellyfin key says so instead of scanning', async () => {
    const stores = memoryStores();
    const app = await buildApp({
      config: loadConfig({ RENAISSANCE_HUB_DB: ':memory:', JELLYFIN_URL: STANDIN_URL }),
      stores,
      authenticator,
      startRunner: false,
      tagTickMs: 0,
      careTickMs: 0,
    });
    await app.ready();
    const res = await app.inject({ method: 'POST', url: '/care/scan', headers: auth('tok-sahil') });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: 'jellyfin_not_configured' });
    const list = await app.inject({ url: '/care', headers: auth('tok-sahil') });
    expect(list.json()).toEqual({ scan: { running: false, done: 0, total: 0 }, findings: [] });
    await app.close();
  });
});
