import { describe, expect, it } from 'vitest';

import { createHubClient } from '../src/index';
import { scrobbleClient } from '../src/scrobbling';

import {
  ListenInput,
  ScrobbleStatus,
  ScrobbleTracker,
  scrobbleThreshold,
  shouldScrobble,
} from '../src/scrobble';
import type { ListenInput as ListenInputT, ScrobbleSong, ScrobbleUpdate } from '../src/scrobble';

const song = (duration: number, id = 's1'): ScrobbleSong => ({
  id,
  title: 'Fireman',
  artist: 'Lil Wayne',
  album: 'Tha Carter II',
  duration,
});

function tracker(start = 1_700_000_000_000) {
  let now = start;
  const nowPlaying: ScrobbleSong[] = [];
  const listens: ListenInputT[] = [];
  const t = new ScrobbleTracker(
    { nowPlaying: (s) => nowPlaying.push(s), listen: (l) => listens.push(l) },
    () => now,
  );
  /** Plays `seconds` of the song in one-second updates from `from`. */
  const play = (s: ScrobbleSong, key: number, from: number, seconds: number) => {
    for (let p = from; p <= from + seconds; p += 1) {
      t.update({ song: s, key, status: 'playing', position: p });
      now += 1000;
    }
  };
  const send = (u: ScrobbleUpdate) => t.update(u);
  return { t, nowPlaying, listens, play, send, advance: (ms: number) => (now += ms) };
}

describe('the scrobble rule', () => {
  it('is half the song or four minutes, whichever comes first', () => {
    expect(scrobbleThreshold(200)).toBe(100);
    expect(scrobbleThreshold(480)).toBe(240);
    expect(scrobbleThreshold(600)).toBe(240);
    expect(scrobbleThreshold(31)).toBe(15.5);
  });

  it('never counts songs of 30 seconds or less, or of unknown length', () => {
    expect(scrobbleThreshold(30)).toBeNull();
    expect(scrobbleThreshold(5)).toBeNull();
    expect(scrobbleThreshold(0)).toBeNull();
    expect(scrobbleThreshold(Number.NaN)).toBeNull();
    expect(shouldScrobble(30, 30)).toBe(false);
  });

  it('counts at the threshold and not before', () => {
    expect(shouldScrobble(200, 99.9)).toBe(false);
    expect(shouldScrobble(200, 100)).toBe(true);
    expect(shouldScrobble(1000, 240)).toBe(true);
    expect(shouldScrobble(1000, 239)).toBe(false);
  });
});

describe('ScrobbleTracker', () => {
  it('says now playing once when a song starts, and scrobbles once past the rule', () => {
    const { nowPlaying, listens, play } = tracker();
    play(song(200), 1, 0, 150);
    expect(nowPlaying).toHaveLength(1);
    expect(listens).toHaveLength(1);
    expect(listens[0]).toMatchObject({ listenedAt: 1_700_000_000, played: 100 });
    expect(ListenInput.safeParse(listens[0]).success).toBe(true);
  });

  it('scrobbles a long song after four minutes', () => {
    const { listens, play } = tracker();
    play(song(900), 1, 0, 239);
    expect(listens).toHaveLength(0);
    play(song(900), 1, 240, 1);
    expect(listens).toHaveLength(1);
  });

  it('never announces or scrobbles a song of 30 seconds or less', () => {
    const { nowPlaying, listens, play } = tracker();
    play(song(30), 1, 0, 30);
    expect(nowPlaying).toHaveLength(0);
    expect(listens).toHaveLength(0);
  });

  it('never reports a sample or preview', () => {
    const { nowPlaying, listens, send } = tracker();
    for (let p = 0; p < 200; p += 1)
      send({ song: song(200), key: 1, status: 'playing', position: p, sample: true });
    expect(nowPlaying).toHaveLength(0);
    expect(listens).toHaveLength(0);
  });

  it('does not count a seek forward as listening', () => {
    const { listens, play, send } = tracker();
    play(song(200), 1, 0, 10);
    send({ song: song(200), key: 1, status: 'playing', position: 190 });
    expect(listens).toHaveLength(0);
    play(song(200), 1, 190, 9);
    expect(listens).toHaveLength(0);
  });

  it('does not count paused time', () => {
    const { listens, play, send } = tracker();
    play(song(200), 1, 0, 50);
    for (let i = 0; i < 100; i += 1)
      send({ song: song(200), key: 1, status: 'paused', position: 50 });
    expect(listens).toHaveLength(0);
    play(song(200), 1, 50, 50);
    expect(listens).toHaveLength(1);
  });

  it('starts a new play for the next song and for the same song repeated', () => {
    const { nowPlaying, listens, play, send } = tracker();
    play(song(100, 'a'), 1, 0, 60);
    play(song(100, 'b'), 2, 0, 60);
    expect(listens.map((l) => l.song.id)).toEqual(['a', 'b']);
    send({ song: song(100, 'b'), key: 2, status: 'ended', position: 100 });
    play(song(100, 'b'), 2, 0, 60);
    expect(listens).toHaveLength(3);
    expect(nowPlaying).toHaveLength(3);
    expect(listens[2]!.listenedAt).toBeGreaterThan(listens[1]!.listenedAt);
  });

  it('does not count a seek back to the start of a song not yet scrobbled as a new play', () => {
    const { listens, nowPlaying, play } = tracker();
    play(song(200), 1, 0, 40);
    play(song(200), 1, 0, 70);
    expect(nowPlaying).toHaveLength(1);
    expect(listens).toHaveLength(1);
  });

  it('forgets the play when nothing is playing', () => {
    const { t, play, send } = tracker();
    play(song(200), 1, 0, 20);
    send({ song: null, key: null, status: 'idle', position: 0 });
    expect(t.played).toBe(0);
  });
});

describe('ScrobbleStatus', () => {
  it('accepts the hub answer shape', () => {
    expect(
      ScrobbleStatus.parse({
        enabled: true,
        lastfm: { available: false, connected: false },
        listenbrainz: { connected: true, user: 'sahil', error: 'reconnect' },
        queued: 2,
      }).queued,
    ).toBe(2);
  });
});

describe('scrobbleClient', () => {
  it('calls the hub routes with the token and checks the answers', async () => {
    const status = {
      enabled: true,
      lastfm: { available: true, connected: false },
      listenbrainz: { connected: false },
      queued: 0,
    };
    const calls: { url: string; method: string; body: unknown; auth: string | null }[] = [];
    const fetchMock = (async (url: string, init: RequestInit) => {
      calls.push({
        url,
        method: init.method ?? 'GET',
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        auth: new Headers(init.headers).get('authorization'),
      });
      if (url.endsWith('/now-playing')) return new Response(null, { status: 204 });
      if (url.endsWith('/listen')) return Response.json({ result: 'queued' });
      if (url.endsWith('/connect')) return Response.json({ url: 'http://lastfm.test/auth' });
      return Response.json(status);
    }) as unknown as typeof fetch;
    const api = scrobbleClient(
      createHubClient({ url: 'http://hub.test/', token: 'tok', fetch: fetchMock }),
    );
    expect((await api.status()).queued).toBe(0);
    await api.setEnabled({ enabled: false });
    expect(await api.lastfmConnect('http://app.test/settings')).toEqual({
      url: 'http://lastfm.test/auth',
    });
    await api.lastfmSession('t', 's');
    await api.listenBrainzConnect('lb');
    await api.disconnect('lastfm');
    await api.nowPlaying({ song: song(200) });
    expect(
      (await api.listen({ song: song(200), listenedAt: 1_700_000_000, played: 100 })).result,
    ).toBe('queued');
    expect(calls.map((c) => `${c.method} ${c.url.replace('http://hub.test', '')}`)).toEqual([
      'GET /scrobble',
      'POST /scrobble/settings',
      'POST /scrobble/lastfm/connect',
      'POST /scrobble/lastfm/session',
      'POST /scrobble/listenbrainz',
      'DELETE /scrobble/lastfm',
      'POST /scrobble/now-playing',
      'POST /scrobble/listen',
    ]);
    expect(calls.every((c) => c.auth === 'Bearer tok')).toBe(true);
    expect(calls[4]!.body).toEqual({ token: 'lb' });
  });
});
