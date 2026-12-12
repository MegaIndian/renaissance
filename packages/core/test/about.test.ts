import { describe, expect, it } from 'vitest';

import {
  ABOUT_ID,
  AboutAnswer,
  AboutTarget,
  citationProblems,
  createAboutClient,
  latinDigits,
  wikiLanguages,
  yearsIn,
} from '../src/about';
import { HubError } from '../src/hub-client';

const answer: AboutAnswer = {
  kind: 'album',
  id: 'jf-1',
  facts: { title: 'Kind of Blue', labels: ['Columbia'], genres: ['jazz'], year: 1959 },
  sources: [{ id: 'musicbrainz', title: 'Kind of Blue', url: 'https://musicbrainz.org/x' }],
  reason: 'no_key',
  fetchedAt: '2026-12-12T00:00:00.000Z',
};

describe('about (F81)', () => {
  it('reads Gujarati and Devanagari years as Latin ones', () => {
    expect(latinDigits('૧૯૬૬ और १९६७')).toBe('1966 और 1967');
    expect(yearsIn('born ૬ જાન્યુઆરી ૧૯૬૬, active 1992 to 2024; 12345 is no year')).toEqual([
      '1966',
      '1992',
      '2024',
    ]);
  });

  it('wants a source on every sentence, a known one, and the years it states', () => {
    const texts = { musicbrainz: 'First released: 1959', wikipedia: 'Recorded in 1959.' };
    expect(
      citationProblems(
        [
          { text: 'Out in 1959.', sources: ['musicbrainz'] },
          { text: 'Uncited.', sources: [] },
          { text: 'From Wikidata.', sources: ['wikidata'] },
          { text: 'A prize in 1961.', sources: ['wikipedia'] },
          { text: 'Both say 1959.', sources: ['wikipedia', 'musicbrainz'] },
        ],
        texts,
      ),
    ).toEqual([
      { index: 1, problem: 'no_source' },
      { index: 2, problem: 'unknown_source', source: 'wikidata' },
      { index: 3, problem: 'year_not_in_sources', year: '1961' },
    ]);
  });

  it('tries Gujarati, then Hindi, then English Wikipedia for a Gujarati reader', () => {
    expect(wikiLanguages('gu')).toEqual(['gu', 'hi', 'en']);
    expect(wikiLanguages('en')).toEqual(['en']);
  });

  it('takes library and MusicBrainz ids, nothing that could leave the path', () => {
    expect(ABOUT_ID.test('a1b2c3')).toBe(true);
    expect(ABOUT_ID.test('mb:release-group:8e8a594f-2175-38c7-a871-abb68ec363e7')).toBe(true);
    expect(ABOUT_ID.test('mb:recording:8e8a594f-2175-38c7-a871-abb68ec363e7')).toBe(false);
    expect(ABOUT_ID.test('../x')).toBe(false);
    expect(AboutTarget.safeParse({ kind: 'song', id: 'x' }).success).toBe(false);
  });

  it('refuses a summary sentence with no source in the answer shape', () => {
    const bad = {
      ...answer,
      summary: {
        sentences: [{ text: 'x', sources: [] }],
        language: 'en',
        model: 'm',
        hash: 'h',
      },
    };
    expect(AboutAnswer.safeParse(bad).success).toBe(false);
  });

  it('gets and reports through the hub with the token and the language', async () => {
    const calls: { url: string; method: string; auth: string | undefined }[] = [];
    const client = createAboutClient({
      url: 'http://hub.test/',
      token: 't',
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({
          url,
          method: init.method ?? 'GET',
          auth: (init.headers as Record<string, string>).authorization,
        });
        if (url.includes('missing'))
          return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
        return new Response(JSON.stringify(answer), { status: 200 });
      }) as typeof fetch,
    });
    expect(await client.get('album', 'jf-1', 'gu')).toEqual(answer);
    await client.report('album', 'mb:release-group:x', 'en', 'abc');
    expect(calls).toEqual([
      { url: 'http://hub.test/about/album/jf-1?language=gu', method: 'GET', auth: 'Bearer t' },
      {
        url: 'http://hub.test/about/album/mb%3Arelease-group%3Ax/report/abc?language=en',
        method: 'POST',
        auth: 'Bearer t',
      },
    ]);
    const missing = await client.get('artist', 'missing', 'en').catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(HubError);
    expect(missing).toMatchObject({ status: 404, code: 'not_found' });
  });
});
