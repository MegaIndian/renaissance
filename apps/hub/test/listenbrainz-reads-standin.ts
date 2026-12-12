/**
 * The ListenBrainz reads the "From ListenBrainz" mix uses (F49), for the stand-in in
 * `scrobble-standin.ts`: recommendations and recording names from responses recorded off the real
 * API (a public test account, its name replaced), and a Weekly Jams and Weekly Exploration that
 * mix the demo library's songs (docker/demo/tracks.json) with recorded songs no demo server has,
 * so the mix shows both halves. The playlists never expire.
 */
import { readFileSync } from 'node:fs';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/listenbrainz/${name}`, import.meta.url), 'utf8'));

export const STANDIN_JAMS_ID = '0d5a9d1e-6f1c-4f7a-9a51-2b1f8a2c0001';
export const STANDIN_EXPLORATION_ID = '0d5a9d1e-6f1c-4f7a-9a51-2b1f8a2c0002';

interface JspfTrack {
  title: string;
  creator: string;
  identifier?: string[];
}

function demoTracks(): JspfTrack[] {
  try {
    const demo = JSON.parse(
      readFileSync(new URL('../../../docker/demo/tracks.json', import.meta.url), 'utf8'),
    ) as { tracks: { title: string; artist: string }[] };
    return demo.tracks.map((t) => ({ title: t.title, creator: t.artist }));
  } catch {
    return [];
  }
}

function playlistOf(file: string, id: string, title: string, extra: JspfTrack[]): unknown {
  const recorded = fixture(file) as { playlist: { track: unknown[] } & Record<string, unknown> };
  return {
    playlist: {
      ...recorded.playlist,
      identifier: `https://listenbrainz.org/playlist/${id}`,
      title,
      track: [...extra, ...recorded.playlist.track],
    },
  };
}

/** The answer for a ListenBrainz read path, or undefined when it is not one of these. */
export function listenBrainzRead(
  path: string,
  query: URLSearchParams,
  user = 'standin-lb',
): { status: number; body: unknown } | undefined {
  const parts = path.split('/').filter(Boolean);
  // /1/cf/recommendation/user/{user}/recording
  if (parts[1] === 'cf' && parts[2] === 'recommendation' && parts[5] === 'recording') {
    const body = fixture('recommendations.json') as { payload: Record<string, unknown> };
    return { status: 200, body: { payload: { ...body.payload, user_name: parts[4] } } };
  }
  // /1/user/{user}/playlists/createdfor
  if (parts[1] === 'user' && parts[3] === 'playlists' && parts[4] === 'createdfor') {
    const forUser = decodeURIComponent(parts[2] ?? user);
    const week = new Date().toISOString().slice(0, 10);
    const expires = new Date(Date.now() + 14 * 24 * 60 * 60_000).toISOString();
    const entry = (id: string, title: string, patch: string) => ({
      playlist: {
        identifier: `https://listenbrainz.org/playlist/${id}`,
        title,
        date: new Date().toISOString(),
        creator: 'listenbrainz',
        track: [],
        extension: {
          'https://musicbrainz.org/doc/jspf#playlist': {
            additional_metadata: {
              algorithm_metadata: { source_patch: patch },
              expires_at: expires,
            },
            created_for: forUser,
            creator: 'listenbrainz',
            public: true,
          },
        },
      },
    });
    return {
      status: 200,
      body: {
        count: 2,
        offset: 0,
        playlist_count: 2,
        playlists: [
          entry(STANDIN_JAMS_ID, `Weekly Jams for ${forUser}, week of ${week}`, 'weekly-jams'),
          entry(
            STANDIN_EXPLORATION_ID,
            `Weekly Exploration for ${forUser}, week of ${week}`,
            'weekly-exploration',
          ),
        ],
      },
    };
  }
  // /1/playlist/{mbid}
  if (parts[1] === 'playlist' && parts[2]) {
    if (parts[2] === STANDIN_JAMS_ID)
      return {
        status: 200,
        body: playlistOf('weekly-jams.json', STANDIN_JAMS_ID, 'Weekly Jams', demoTracks()),
      };
    if (parts[2] === STANDIN_EXPLORATION_ID)
      return {
        status: 200,
        body: playlistOf(
          'weekly-exploration.json',
          STANDIN_EXPLORATION_ID,
          'Weekly Exploration',
          [],
        ),
      };
    return { status: 404, body: { code: 404, error: 'Cannot find playlist' } };
  }
  // /1/metadata/recording/?recording_mbids=…
  if (parts[1] === 'metadata' && parts[2] === 'recording') {
    const all = fixture('metadata.json') as Record<string, unknown>;
    const ids = (query.get('recording_mbids') ?? '').split(',');
    return {
      status: 200,
      body: Object.fromEntries(ids.filter((id) => id in all).map((id) => [id, all[id]])),
    };
  }
  return undefined;
}
