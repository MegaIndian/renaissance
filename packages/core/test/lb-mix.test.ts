import { describe, expect, it } from 'vitest';

import { createHubClient } from '../src/index';
import {
  LB_SIMPLE_MIN_MATCHES,
  LbMixAnswer,
  caaArt,
  listenBrainzMixClient,
  listenBrainzUserUrl,
  mergeMixSongs,
  metadataSongs,
  pickWeeklyPlaylists,
  playlistSongs,
  recommendationIds,
  recordingIdFrom,
  showMixOnHome,
} from '../src/listenbrainz-mix';
import type { LbMixSong } from '../src/listenbrainz-mix';

const A = '5b44c236-cbb0-4e54-a8b1-c344b76e1b8f';
const B = '72d364a2-3cfc-432d-8430-1b45efb99bca';
const RELEASE = '0b2a9196-d842-4a2b-89ea-d77838789384';
const PL1 = '54cc305b-f68e-4ab8-a2b9-3188727a3b5b';
const PL2 = '97311398-1604-4bb3-8a6e-435e5e241dd2';
const PL3 = '55f2a01f-3974-46ca-8461-a8a84886eba4';
const JSPF = 'https://musicbrainz.org/doc/jspf#playlist';

describe('recommendationIds', () => {
  it('keeps valid ids, best score first, once each', () => {
    expect(
      recommendationIds({
        payload: {
          mbids: [
            { recording_mbid: B, score: 0.2 },
            { recording_mbid: 'not-an-id', score: 0.9 },
            { recording_mbid: A.toUpperCase(), score: 0.5 },
            { recording_mbid: B, score: 0.1 },
          ],
        },
      }),
    ).toEqual([A, B]);
  });
  it('reads an empty or strange answer as no recommendations', () => {
    expect(recommendationIds(null)).toEqual([]);
    expect(recommendationIds({ payload: { mbids: 'x' } })).toEqual([]);
  });
});

describe('metadataSongs', () => {
  it('names the ids in their order, with album, length and art; drops ids without names', () => {
    const body = {
      [B]: { recording: { name: 'Polyghost', length: 300_400 }, artist: { name: 'Bonobo' } },
      [A]: {
        recording: { name: 'Awake', length: 283_636 },
        artist: { name: 'Tycho' },
        release: { name: 'Awake', caa_id: 8490230955, caa_release_mbid: RELEASE },
      },
      '00000000-0000-4000-8000-000000000000': { recording: {} },
    };
    expect(metadataSongs(body, [A, B, '00000000-0000-4000-8000-000000000000'])).toEqual([
      {
        recordingId: A,
        title: 'Awake',
        artist: 'Tycho',
        album: 'Awake',
        duration: 284,
        art: `https://coverartarchive.org/release/${RELEASE}/8490230955-250.jpg`,
        sources: ['recommended'],
      },
      {
        recordingId: B,
        title: 'Polyghost',
        artist: 'Bonobo',
        duration: 300,
        sources: ['recommended'],
      },
    ]);
    expect(metadataSongs(undefined, [A])).toEqual([]);
  });
});

describe('pickWeeklyPlaylists', () => {
  const entry = (id: string, title: string, patch: string, date: string, expires: string) => ({
    playlist: {
      identifier: `https://listenbrainz.org/playlist/${id}`,
      title,
      date,
      extension: {
        [JSPF]: {
          additional_metadata: { algorithm_metadata: { source_patch: patch }, expires_at: expires },
        },
      },
    },
  });
  const body = {
    playlists: [
      entry(
        PL2,
        'Weekly Jams, week of 08-17',
        'weekly-jams',
        '2026-08-16T22:07:00Z',
        '2026-08-30T22:00:00Z',
      ),
      entry(
        PL1,
        'Weekly Jams, week of 08-24',
        'weekly-jams',
        '2026-08-23T22:07:00Z',
        '2026-09-06T22:00:00Z',
      ),
      entry(
        PL3,
        'Weekly Exploration',
        'weekly-exploration',
        '2026-08-23T22:12:00Z',
        '2026-09-06T22:00:00Z',
      ),
      entry(A, 'Daily Jams', 'daily-jams', '2026-08-24T22:00:00Z', '2026-09-06T22:00:00Z'),
    ],
  };
  it('takes the newest Weekly Jams and Weekly Exploration that have not expired', () => {
    expect(pickWeeklyPlaylists(body, Date.parse('2026-08-25T00:00:00Z'))).toEqual([
      {
        source: 'weekly-jams',
        id: PL1,
        title: 'Weekly Jams, week of 08-24',
        url: `https://listenbrainz.org/playlist/${PL1}/`,
      },
      {
        source: 'weekly-exploration',
        id: PL3,
        title: 'Weekly Exploration',
        url: `https://listenbrainz.org/playlist/${PL3}/`,
      },
    ]);
  });
  it('takes none once they have expired, or from a strange answer', () => {
    expect(pickWeeklyPlaylists(body, Date.parse('2026-12-12T00:00:00Z'))).toEqual([]);
    expect(pickWeeklyPlaylists({ nope: 1 }, 0)).toEqual([]);
  });
});

describe('playlistSongs', () => {
  it('reads title, creator, recording id (string or list), album, length and art', () => {
    const songs = playlistSongs(
      {
        playlist: {
          track: [
            {
              title: 'Apricots',
              creator: 'Bicep',
              album: 'Isles',
              duration: 246_506,
              identifier: [`https://musicbrainz.org/recording/${A}`],
              extension: {
                'https://musicbrainz.org/doc/jspf#track': {
                  additional_metadata: { caa_id: '28387736026', caa_release_mbid: RELEASE },
                },
              },
            },
            {
              title: 'Lydia',
              creator: 'Dauwd',
              identifier: `https://musicbrainz.org/recording/${B}`,
            },
            { title: '', creator: 'Nobody' },
            { title: 'Carefree', creator: 'Kevin MacLeod' },
          ],
        },
      },
      'weekly-jams',
    );
    expect(songs).toEqual([
      {
        title: 'Apricots',
        artist: 'Bicep',
        recordingId: A,
        album: 'Isles',
        duration: 247,
        art: `https://coverartarchive.org/release/${RELEASE}/28387736026-250.jpg`,
        sources: ['weekly-jams'],
      },
      { title: 'Lydia', artist: 'Dauwd', recordingId: B, sources: ['weekly-jams'] },
      { title: 'Carefree', artist: 'Kevin MacLeod', sources: ['weekly-jams'] },
    ]);
    expect(playlistSongs(null, 'weekly-exploration')).toEqual([]);
  });
});

describe('small readers', () => {
  it('recordingIdFrom finds the id in a MusicBrainz address only', () => {
    expect(recordingIdFrom(`https://musicbrainz.org/recording/${A}/`)).toBe(A);
    expect(recordingIdFrom(['x', `https://musicbrainz.org/recording/${B}`])).toBe(B);
    expect(recordingIdFrom('https://musicbrainz.org/recording/nope')).toBeUndefined();
    expect(recordingIdFrom(42)).toBeUndefined();
  });
  it('caaArt needs a release id and a numeric image id', () => {
    expect(caaArt(RELEASE, 1)).toBe(`https://coverartarchive.org/release/${RELEASE}/1-250.jpg`);
    expect(caaArt('x', 1)).toBeUndefined();
    expect(caaArt(RELEASE, '1/../2')).toBeUndefined();
  });
  it('listenBrainzUserUrl escapes the name', () => {
    expect(listenBrainzUserUrl('a b/c')).toBe(
      'https://listenbrainz.org/user/a%20b%2Fc/recommendations/',
    );
  });
});

describe('mergeMixSongs', () => {
  it('keeps each song once, where it first appears, with every source', () => {
    const jams: LbMixSong[] = [
      { title: 'Awake', artist: 'Tycho', sources: ['weekly-jams'] },
      { title: 'Lydia', artist: 'Dauwd', recordingId: B, sources: ['weekly-jams'] },
    ];
    const recs: LbMixSong[] = [
      {
        title: 'Awake',
        artist: 'Tycho',
        recordingId: A,
        art: 'https://x.test/a.jpg',
        sources: ['recommended'],
      },
      { title: 'Lydia (Edit)', artist: 'Dauwd', recordingId: B, sources: ['recommended'] },
    ];
    const merged = mergeMixSongs([jams, recs]);
    expect(merged).toEqual([
      {
        title: 'Awake',
        artist: 'Tycho',
        recordingId: A,
        art: 'https://x.test/a.jpg',
        sources: ['weekly-jams', 'recommended'],
      },
      { title: 'Lydia', artist: 'Dauwd', recordingId: B, sources: ['weekly-jams', 'recommended'] },
    ]);
    // The inputs are not changed.
    expect(jams[0]!.sources).toEqual(['weekly-jams']);
  });
});

describe('showMixOnHome', () => {
  it('shows in advanced mode with any playable song, in simple mode only with enough', () => {
    expect(showMixOnHome('advanced', 1)).toBe(true);
    expect(showMixOnHome('advanced', 0)).toBe(false);
    expect(showMixOnHome('simple', LB_SIMPLE_MIN_MATCHES - 1)).toBe(false);
    expect(showMixOnHome('simple', LB_SIMPLE_MIN_MATCHES)).toBe(true);
  });
});

describe('one strange row', () => {
  it('loses that row only, in every list', () => {
    expect(
      recommendationIds({
        payload: {
          mbids: [{ recording_mbid: A, score: null }, { recording_mbid: 7 }, { recording_mbid: B }],
        },
      }),
    ).toEqual([A, B]);
    expect(
      playlistSongs(
        {
          playlist: {
            track: [
              { title: 'Apricots', creator: 'Bicep', album: null, duration: 'long' },
              'not a track',
              { title: null, creator: 'Bicep' },
              { title: 'Lydia', creator: 'Dauwd' },
            ],
          },
        },
        'weekly-jams',
      ).map((x) => x.title),
    ).toEqual(['Apricots', 'Lydia']);
    const good = {
      playlist: {
        identifier: `https://listenbrainz.org/playlist/${PL1}`,
        title: 'Weekly Jams',
        date: null,
        extension: {
          [JSPF]: { additional_metadata: { algorithm_metadata: { source_patch: 'weekly-jams' } } },
        },
      },
    };
    expect(
      pickWeeklyPlaylists({ playlists: [{ playlist: { title: null } }, good] }, 0).map((p) => p.id),
    ).toEqual([PL1]);
    expect(
      metadataSongs(
        {
          [A]: {
            recording: { name: 'Awake', length: null },
            artist: { name: 'Tycho' },
            release: null,
          },
        },
        [A],
      ),
    ).toEqual([{ recordingId: A, title: 'Awake', artist: 'Tycho', sources: ['recommended'] }]);
  });
});

describe('listenBrainzMixClient', () => {
  it("asks for the profile's mix and checks the answer", async () => {
    const calls: string[] = [];
    const hub = createHubClient({
      url: 'http://hub.test',
      token: 'tok',
      fetch: (async (input: string | URL | Request) => {
        calls.push(String(input));
        return new Response(JSON.stringify({ status: 'not_connected' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    expect(await listenBrainzMixClient(hub).mix('u 1')).toEqual({ status: 'not_connected' });
    expect(calls).toEqual(['http://hub.test/profiles/u%201/listenbrainz-mix']);
    expect(LbMixAnswer.safeParse({ status: 'ready' }).success).toBe(false);
  });
});
