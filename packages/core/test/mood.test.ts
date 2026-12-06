import { describe, expect, it } from 'vitest';

import {
  MOOD_IDLE_MS,
  addRelated,
  classifyEnd,
  describeMood,
  emptyMoodSession,
  liveMoodSession,
  moodAvoidArtists,
  moodChoices,
  moodProfile,
  moodSeeds,
  noteMood,
  genreRarity,
  pickForMood,
  setMoodChips,
} from '../src/mood';
import { track } from './fixtures';

const T0 = 1_000_000_000_000;
const fixed = () => 0.5;

const rap1 = track('r1', { artistName: 'Drake', genres: ['Hip-Hop'], year: 2016, albumId: 'v' });
const rap2 = track('r2', { artistName: 'Future', genres: ['Hip-Hop'], year: 2017 });
const rap3 = track('r3', { artistName: 'Drake', genres: ['Hip-Hop'], year: 2018 });
const rap4 = track('r4', { artistName: 'Travis Scott', genres: ['Hip-Hop', 'Trap'], year: 2018 });
const pop1 = track('p1', { artistName: 'Adele', genres: ['Pop'], year: 2011 });
const pop2 = track('p2', { artistName: 'Ed Sheeran', genres: ['Pop'], year: 2017 });
const bolly = track('b1', { artistName: 'Arijit Singh', genres: ['Bollywood'], year: 2015 });
const library = [rap1, rap2, rap3, rap4, pop1, pop2, bolly];

describe('classifyEnd', () => {
  it('reads a natural end, a play nearly through, an early skip and the middle', () => {
    expect(classifyEnd(12, 200, true)).toBe('complete');
    expect(classifyEnd(190, 200, false)).toBe('complete');
    expect(classifyEnd(8, 200, false)).toBe('skip');
    expect(classifyEnd(90, 200, false)).toBe('partial');
    // a 40-second song left at 25 s is past half: not a skip
    expect(classifyEnd(25, 40, false)).toBe('partial');
  });
});

describe('session', () => {
  it('starts over after 45 minutes without music', () => {
    const s = noteMood(emptyMoodSession(T0), rap1, 'like', T0);
    expect(liveMoodSession(s, T0 + 10 * 60_000)).toBe(s);
    expect(liveMoodSession(s, T0 + MOOD_IDLE_MS + 1).signals).toEqual([]);
  });

  it('an unlike takes a like back instead of stacking', () => {
    let s = noteMood(emptyMoodSession(T0), rap1, 'like', T0);
    s = noteMood(s, rap1, 'unlike', T0);
    expect(s.signals).toEqual([]);
    s = noteMood(s, pop1, 'unlike', T0);
    expect(s.signals.map((x) => x.kind)).toEqual(['unlike']);
  });
});

describe('pickForMood', () => {
  it('offers nothing until the session says something', () => {
    const p = moodProfile(emptyMoodSession(T0), T0);
    expect(pickForMood(p, library, { count: 5, random: fixed })).toEqual([]);
  });

  it('liking a rap song brings more rap, skipping pop keeps pop away', () => {
    let s = emptyMoodSession(T0);
    s = noteMood(s, rap1, 'like', T0);
    s = noteMood(s, pop1, 'skip', T0);
    const picks = pickForMood(moodProfile(s, T0), library, { count: 4, random: fixed });
    const ids = picks.map((t) => t.id);
    expect(ids[0]).toBe('r3'); // same artist and genre
    expect(ids).toContain('r2');
    expect(ids).not.toContain('p1'); // heard
    expect(ids).not.toContain('p2'); // pop pushed away
    expect(ids).not.toContain('r1'); // heard
  });

  it('chips alone set the mood', () => {
    const s = setMoodChips(emptyMoodSession(T0), { genres: ['Bollywood'], decades: [] }, T0);
    const ids = pickForMood(moodProfile(s, T0), library, { count: 3, random: fixed }).map(
      (t) => t.id,
    );
    expect(ids).toEqual(['b1']);
  });

  it('caps one artist per batch and leaves out what is queued', () => {
    const many = Array.from({ length: 6 }, (_, i) =>
      track(`d${i}`, { artistName: 'Drake', genres: ['Hip-Hop'] }),
    );
    const s = noteMood(emptyMoodSession(T0), rap1, 'seed', T0);
    const ids = pickForMood(moodProfile(s, T0), [...many, rap2, rap4], {
      count: 5,
      exclude: new Set(['d0']),
      random: fixed,
    }).map((t) => t.id);
    expect(ids.filter((id) => id.startsWith('d'))).toHaveLength(2);
    expect(ids).not.toContain('d0');
    expect(ids).toContain('r2');
  });

  it('the server mix boost lifts songs with no shared tags', () => {
    let s = noteMood(emptyMoodSession(T0), rap1, 'like', T0);
    s = addRelated(s, ['b1'], 3);
    const ids = pickForMood(moodProfile(s, T0), library, { count: 6, random: fixed }).map(
      (t) => t.id,
    );
    expect(ids).toContain('b1');
  });
});

describe('describe, chips, seeds', () => {
  it('names the mood in the library spelling and what it avoids', () => {
    let s = emptyMoodSession(T0);
    s = noteMood(s, rap1, 'like', T0);
    s = noteMood(s, rap3, 'complete', T0);
    s = noteMood(s, pop1, 'skip', T0);
    s = noteMood(s, pop2, 'skip', T0);
    const d = describeMood(moodProfile(s, T0), s, library);
    expect(d.genres[0]).toBe('Hip-Hop');
    expect(d.artists[0]).toBe('Drake');
    // liked and skipped songs are all from the 2010s: the decade says nothing about this mood
    expect(d.decades).toEqual([]);
    expect(d.avoiding).toContain('Pop');
    expect(d.likes).toBe(1);
    expect(d.skips).toBe(2);
  });

  it('lists the library genres by count and its decades', () => {
    const c = moodChoices(library);
    expect(c.genres[0]).toBe('Hip-Hop');
    expect(c.decades).toEqual([2010]);
  });

  it('seeds are liked songs first, one per artist; heavy skips mark an artist to avoid', () => {
    let s = emptyMoodSession(T0);
    s = noteMood(s, rap2, 'complete', T0);
    s = noteMood(s, rap1, 'like', T0);
    s = noteMood(s, rap3, 'like', T0);
    s = noteMood(s, pop1, 'skip', T0);
    s = noteMood(s, pop1, 'skip', T0);
    expect(moodSeeds(s, library).map((t) => t.id)).toEqual(['r1', 'r2']);
    expect([...moodAvoidArtists(s)]).toEqual(['adele']);
  });
});

describe('genreRarity', () => {
  it('a genre on most songs counts for little, a rare one for a lot', () => {
    const lib = [
      ...Array.from({ length: 12 }, (_, i) => track(`p${i}`, { genres: ['Pop'] })),
      track('f1', { genres: ['Pop', 'Indie Folk'] }),
    ];
    const r = genreRarity(lib);
    expect(r.get('pop')).toBe(0.2);
    expect(r.get('indie folk')).toBe(1.5);
  });

  it('a liked indie-folk pop song brings indie folk before plain pop', () => {
    const lib = [
      ...Array.from({ length: 10 }, (_, i) =>
        track(`p${i}`, { artistName: `Pop ${i}`, genres: ['Pop'] }),
      ),
      track('f1', { artistName: 'Folk A', genres: ['Pop', 'Indie Folk'] }),
      track('f2', { artistName: 'Folk B', genres: ['Pop', 'Indie Folk'] }),
    ];
    const s = noteMood(emptyMoodSession(T0), lib[10]!, 'like', T0);
    const ids = pickForMood(moodProfile(s, T0), lib, { count: 1, random: fixed }).map((t) => t.id);
    expect(ids).toEqual(['f2']);
  });
});

describe('mood tags (F77)', () => {
  const songs = [
    track('c1', { artistName: 'A', genres: ['Pop'] }),
    track('c2', { artistName: 'B', genres: ['Pop'] }),
    track('e1', { artistName: 'C', genres: ['Pop'] }),
    track('e2', { artistName: 'D', genres: ['Pop'] }),
  ];
  const tagged: Record<string, { moods: ('chill' | 'energetic')[]; energy: number }> = {
    c1: { moods: ['chill'], energy: 0.2 },
    c2: { moods: ['chill'], energy: 0.25 },
    e1: { moods: ['energetic'], energy: 0.9 },
    e2: { moods: ['energetic'], energy: 0.85 },
  };
  const tags = (id: string) => tagged[id];

  it('a mood chip picks the songs tagged with it', () => {
    const s = setMoodChips(emptyMoodSession(T0), { genres: [], decades: [], moods: ['chill'] }, T0);
    const ids = pickForMood(moodProfile(s, T0), songs, { count: 4, random: fixed, tags }).map(
      (t) => t.id,
    );
    expect(ids.sort()).toEqual(['c1', 'c2']);
  });

  it('liking a calm song leads to calm songs, and the summary says so', () => {
    const s = noteMood(emptyMoodSession(T0), songs[0]!, 'like', T0, tags('c1'));
    const p = moodProfile(s, T0);
    const ids = pickForMood(p, songs, { count: 1, random: fixed, tags }).map((t) => t.id);
    expect(ids).toEqual(['c2']);
    const d = describeMood(p, s, songs);
    expect(d.moods).toEqual(['chill']);
    expect(d.energy).toBe('low');
  });
});

describe('classifyEnd on short songs', () => {
  it('an 8-second interlude skipped at second 1 is a skip, played to second 6 is complete', () => {
    expect(classifyEnd(1, 8, false)).toBe('skip');
    expect(classifyEnd(6, 8, false)).toBe('complete');
  });
});

describe('artist and title splitting stay fast', () => {
  it('handles a name of many spaces quickly and keeps the answers', async () => {
    const { firstArtist } = await import('../src/mood');
    const { primaryArtist, songTitle } = await import('../src/hub');
    const spaces = ' '.repeat(50_000);
    const started = Date.now();
    firstArtist(`a${spaces}b`);
    primaryArtist(`a${spaces}b`);
    songTitle(`a${spaces}(ft${'(ft'.repeat(10_000)}`);
    expect(Date.now() - started).toBeLessThan(500);
    expect(firstArtist('Drake feat. Future')).toBe('Drake');
    expect(primaryArtist('Lil Tjay feat. 6LACK')).toBe('Lil Tjay');
    expect(primaryArtist('Drake & Future')).toBe('Drake');
    expect(songTitle('Halo (feat. X)')).toBe('Halo');
    expect(songTitle('Halo - Remastered 2011')).toBe('Halo');
    expect(songTitle('Halo [Radio Edit]')).toBe('Halo');
    expect(songTitle('Halo (feat. X) - Radio Edit')).toBe('Halo');
    expect(songTitle('Back to Black - Live')).toBe('Back to Black - Live');
  });
});
