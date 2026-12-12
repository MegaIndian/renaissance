import { describe, expect, it, vi } from 'vitest';

import type { DjIntro } from '../src/dj';
import {
  DjIntroRequest,
  FEW_SONGS,
  MAX_INTROS_PER_HOUR,
  MAX_INTRO_WORDS,
  advance,
  createDjClient,
  introProblem,
  introRequest,
  newSchedule,
  partOfDay,
  shouldIntroduce,
  spokenSeconds,
} from '../src/dj';
import { HubError } from '../src/hub-client';
import { Track } from '../src/models';
import { Settings, parseSettings } from '../src/settings';

const track = Track.parse({
  id: 'jf-1',
  title: 'Monkeys Spinning Monkeys',
  artistIds: ['a1'],
  artistName: 'Kevin MacLeod',
  albumTitle: 'Demo',
  duration: 120,
  year: 2014,
  genres: ['Electronic', 'Comedy', 'Soundtrack', 'Extra'],
  isFavorite: false,
  playCount: 0,
});

describe('introRequest', () => {
  it('sends only what the library knows about the song', () => {
    const request = introRequest(track, { language: 'en', hour: 20, reason: 'from Discover' });
    expect(request).toEqual({
      trackId: 'jf-1',
      title: 'Monkeys Spinning Monkeys',
      artist: 'Kevin MacLeod',
      album: 'Demo',
      year: 2014,
      genres: ['Electronic', 'Comedy', 'Soundtrack'],
      reason: 'from Discover',
      partOfDay: 'evening',
      language: 'en',
    });
    expect(DjIntroRequest.parse(request)).toEqual(request);
  });

  it('leaves out an album, a year or genres the song does not have', () => {
    const bare = Track.parse({ ...track, albumTitle: undefined, year: undefined, genres: [] });
    expect(Object.keys(introRequest(bare, { language: 'gu' })).sort()).toEqual([
      'artist',
      'language',
      'title',
      'trackId',
    ]);
  });
});

describe('partOfDay', () => {
  it('splits the day by the device’s hour', () => {
    expect([4, 5, 11, 12, 16, 17, 21, 22, 0].map(partOfDay)).toEqual([
      'night',
      'morning',
      'morning',
      'afternoon',
      'afternoon',
      'evening',
      'evening',
      'night',
      'night',
    ]);
  });
});

describe('introProblem', () => {
  const facts = { title: 'Carefree', artist: 'Kevin MacLeod', year: 2014, language: 'en' };

  it('passes an intro made of the facts', () => {
    expect(introProblem('Carefree by Kevin MacLeod, from 2014.', facts)).toBeNull();
    expect(introProblem('A light one for your evening. Here is Carefree.', facts)).toBeNull();
  });

  it('refuses a figure it was not given', () => {
    expect(introProblem('Carefree, a number 1 hit from 2014.', facts)).toBe('unknown_figure');
    expect(introProblem('Carefree from 1987.', facts)).toBe('unknown_figure');
    expect(introProblem('Carefree, ૧૯૮૭.', facts)).toBe('unknown_figure');
    expect(introProblem('Carefree, ૨૦૧૪.', facts)).toBeNull();
  });

  it('refuses more than two sentences or about 12 seconds of words', () => {
    expect(introProblem('One. Two. Three.', facts)).toBe('too_long');
    expect(
      introProblem(Array.from({ length: MAX_INTRO_WORDS + 1 }, () => 'word').join(' '), facts),
    ).toBe('too_long');
  });

  it('lets the facts be quoted as written, brackets, hashes and abbreviations included', () => {
    const odd = {
      title: 'Song [Remastered 2011]',
      artist: 'Calvin Harris feat. Rihanna',
      album: '#1 Hits Vol. 2',
      language: 'en',
    };
    expect(
      introProblem(
        'Up next, Song [Remastered 2011] by Calvin Harris feat. Rihanna. From #1 Hits Vol. 2.',
        odd,
      ),
    ).toBeNull();
    expect(introProblem('Song [Remastered 2011], number 3 on the charts.', odd)).toBe(
      'unknown_figure',
    );
  });

  it('takes facts out as whole words only', () => {
    const facts = { title: 'Adele Song', artist: 'Adele', album: '21', year: 2021, language: 'en' };
    expect(introProblem('From 2021, the album 21: Adele Song.', facts)).toBeNull();
    expect(introProblem('Adele Song, 2121 plays.', facts)).toBe('unknown_figure');
    // The language code is not a quoted word: "en" inside "golden" stays.
    expect(introProblem('A golden one from Adele.', facts)).toBeNull();
  });

  it('refuses markup and empty words', () => {
    expect(introProblem('  ', facts)).toBe('empty');
    expect(introProblem('Carefree from {album}', facts)).toBe('markup');
    expect(introProblem('<b>Carefree</b>', facts)).toBe('markup');
  });
});

describe('spokenSeconds', () => {
  it('keeps the longest allowed intro near 12 seconds', () => {
    const longest = Array.from({ length: MAX_INTRO_WORDS }, () => 'word').join(' ');
    expect(spokenSeconds(longest)).toBeLessThanOrEqual(12.5);
    expect(spokenSeconds('Up next, Carefree.')).toBeGreaterThan(1);
  });
});

describe('when the DJ speaks', () => {
  const run = (every: 'every' | 'few' | 'start', songs: number) => {
    let schedule = newSchedule();
    const spoken: boolean[] = [];
    for (let i = 0; i < songs; i++) {
      const now = i * 180_000;
      const yes = shouldIntroduce(every, schedule, now);
      spoken.push(yes);
      schedule = advance(schedule, yes, now);
    }
    return spoken;
  };

  it('every song', () => {
    expect(run('every', 4)).toEqual([true, true, true, true]);
  });

  it(`every few songs: the first, then every ${FEW_SONGS}rd`, () => {
    expect(run('few', 7)).toEqual([true, false, false, true, false, false, true]);
  });

  it('only at the start of a mix', () => {
    expect(run('start', 4)).toEqual([true, false, false, false]);
    // A new mix starts the count again.
    expect(shouldIntroduce('start', newSchedule(), 0)).toBe(true);
  });

  it(`stops at ${MAX_INTROS_PER_HOUR} an hour, then carries on`, () => {
    let schedule = newSchedule();
    for (let i = 0; i < MAX_INTROS_PER_HOUR; i++) schedule = advance(schedule, true, i * 1000);
    expect(shouldIntroduce('every', schedule, 30_000)).toBe(false);
    expect(shouldIntroduce('every', schedule, 61 * 60_000)).toBe(true);
  });

  it('counts a skipped song as a song', () => {
    let schedule = advance(newSchedule(), true, 0);
    schedule = advance(schedule, false, 1);
    expect(schedule).toMatchObject({ songInMix: 2, sinceIntro: 2 });
  });
});

describe('settings', () => {
  it('has the DJ off by default, every few songs, automatic voice', () => {
    expect(Settings.parse({}).dj).toEqual({ enabled: false, every: 'few' });
  });

  it('keeps the other settings when the stored DJ value is garbage', () => {
    expect(parseSettings({ mode: 'advanced', dj: { enabled: 'yes' } })).toMatchObject({
      mode: 'advanced',
      dj: { enabled: false, every: 'few' },
    });
  });
});

describe('createDjClient', () => {
  const answer: DjIntro = {
    text: 'Up next, Carefree by Kevin MacLeod.',
    language: 'en',
    source: 'template',
    cached: false,
    reason: 'no_key',
  };

  it('posts the request with the token and parses the answer', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(answer), { status: 200 }));
    const client = createDjClient({ url: 'http://hub.test/', token: 'tok', fetch });
    const request = introRequest(track, { language: 'en' });
    await expect(client.intro(request)).resolves.toEqual(answer);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://hub.test/dj/intro');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body as string)).toEqual(request);
  });

  it('throws the hub’s error code', async () => {
    const fetch = vi.fn(
      async () => new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429 }),
    );
    const client = createDjClient({ url: 'http://hub.test', fetch });
    const error = await client.intro(introRequest(track, { language: 'en' })).catch((e) => e);
    expect(error).toBeInstanceOf(HubError);
    expect(error).toMatchObject({ status: 429, code: 'rate_limited' });
  });
});
