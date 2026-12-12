/**
 * MusicBrainz answers as the facts block of "About" (F81), and every source as the text a summary
 * may draw on. Pure, so the recorded responses in `test/fixtures/about` cover it.
 */
import type { AboutFacts, AboutSource } from '@renaissance/core/about';

import type {
  MbArtistAbout,
  MbReleaseEdition,
  MbReleaseGroupAbout,
  MbTag,
  MbUrlRelation,
} from '../catalogue/musicbrainz.js';
import type { WikipediaIntro } from './wikimedia.js';
import { qidFrom, wikipediaPageFrom } from './wikimedia.js';

/** Genres shown and given to the model: MusicBrainz's genres by votes, then the top tags. */
export const MAX_GENRES = 5;
/** The excerpt shown without a summary: the intro cut at a sentence near this length. */
export const EXCERPT_CHARS = 600;
/** The most of a Wikipedia intro the model reads. */
export const SOURCE_CHARS = 4_000;

const yearOf = (date: string | null | undefined): number | undefined => {
  const m = /^(\d{4})/.exec(date ?? '');
  return m ? Number(m[1]) : undefined;
};

export function topGenres(genres: MbTag[] = [], tags: MbTag[] = []): string[] {
  const byVotes = (a: MbTag, b: MbTag) => (b.count ?? 0) - (a.count ?? 0);
  const names = [...[...genres].sort(byVotes), ...[...tags].sort(byVotes)].map((g) =>
    g.name.toLowerCase(),
  );
  return [...new Set(names)].slice(0, MAX_GENRES);
}

/** The Wikidata item and any direct Wikipedia pages a MusicBrainz entity links to. */
export function linksOf(relations: MbUrlRelation[] = []): {
  qid?: string;
  wikipedia: { language: string; title: string }[];
} {
  let qid: string | undefined;
  const wikipedia: { language: string; title: string }[] = [];
  for (const r of relations) {
    const url = r.url?.resource;
    if (!url) continue;
    if (r.type === 'wikidata' && !qid) qid = qidFrom(url);
    if (r.type === 'wikipedia') {
      const page = wikipediaPageFrom(url);
      if (page) wikipedia.push(page);
    }
  }
  return qid ? { qid, wikipedia } : { wikipedia };
}

/**
 * The edition the facts describe: an official one from the first release date (the most precise
 * date wins), then the earliest; formats nobody plays (reel-to-reel, cassette) only when nothing
 * else is that early. The track count is the one most editions have, so a bonus-track reissue or
 * a three-reel tape does not set it.
 */
export function firstEdition(
  editions: MbReleaseEdition[],
  firstDate: string | undefined,
): { edition?: MbReleaseEdition; tracks?: number } {
  const counts = new Map<number, number>();
  for (const e of editions) {
    const n = (e.media ?? []).reduce((sum, m) => sum + (m['track-count'] ?? 0), 0);
    if (n > 0) counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  const tracks = [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
  const rare = (e: MbReleaseEdition) =>
    (e.media ?? []).some((m) => /reel|cassette|cartridge/i.test(m.format ?? ''));
  // The first release date's own edition, then a common format, then the earliest year, then the
  // most precise date within that year ("1959-08-17" before a bare "1959"), then the date itself.
  const rank = (e: MbReleaseEdition): [number, number, string, number, string] => [
    firstDate && e.date === firstDate ? 0 : 1,
    rare(e) ? 1 : 0,
    (e.date ?? '9999').slice(0, 4),
    -(e.date ?? '').length,
    e.date ?? '9999',
  ];
  const sorted = [...editions].sort((a, b) => {
    const x = rank(a);
    const y = rank(b);
    for (let i = 0; i < x.length; i++) {
      if (x[i]! < y[i]!) return -1;
      if (x[i]! > y[i]!) return 1;
    }
    return 0;
  });
  const out: { edition?: MbReleaseEdition; tracks?: number } = {};
  if (sorted[0]) out.edition = sorted[0];
  if (tracks !== undefined) out.tracks = tracks;
  return out;
}

const credit = (group: MbReleaseGroupAbout): string | undefined => {
  const names = (group['artist-credit'] ?? [])
    .map((c) => `${c.name}${c.joinphrase ?? ''}`)
    .join('')
    .trim();
  return names || undefined;
};

export function albumFacts(
  group: MbReleaseGroupAbout,
  editions: MbReleaseEdition[],
  editionCount: number,
): AboutFacts {
  const { edition, tracks } = firstEdition(editions, group['first-release-date']);
  const labels = [
    ...new Set(
      (edition?.['label-info'] ?? [])
        .map((l) => l.label?.name?.trim())
        .filter((n): n is string => !!n),
    ),
  ];
  const type = [group['primary-type'], ...(group['secondary-types'] ?? [])]
    .filter(Boolean)
    .join(' + ');
  const facts: AboutFacts = {
    title: group.title,
    labels,
    genres: topGenres(group.genres, group.tags),
  };
  const artist = credit(group);
  if (artist) facts.artist = artist;
  const year = yearOf(group['first-release-date']);
  if (year) facts.year = year;
  if (type) facts.type = type;
  if (group.disambiguation) facts.disambiguation = group.disambiguation;
  if (tracks) facts.tracks = tracks;
  const format = edition?.media?.[0]?.format;
  if (format) facts.format = format;
  if (editionCount > 0) facts.editions = editionCount;
  return facts;
}

export function artistFacts(artist: MbArtistAbout): AboutFacts {
  const facts: AboutFacts = {
    title: artist.name,
    labels: [],
    genres: topGenres(artist.genres, artist.tags),
  };
  const begin = yearOf(artist['life-span']?.begin);
  if (begin) facts.year = begin;
  const end = yearOf(artist['life-span']?.end);
  if (end) facts.endYear = end;
  if (artist.type) facts.type = artist.type;
  const area = artist.area?.name ?? artist.country;
  if (area) facts.area = area;
  if (artist.disambiguation) facts.disambiguation = artist.disambiguation;
  return facts;
}

/** The facts as the lines a summary may cite as `musicbrainz` (labelled, one per line, English). */
export function factsText(kind: 'album' | 'artist', facts: AboutFacts): string {
  const lines: string[] = [`${kind === 'album' ? 'Album' : 'Artist'}: ${facts.title}`];
  if (facts.artist) lines.push(`Artist: ${facts.artist}`);
  if (facts.type) lines.push(`Type: ${facts.type}`);
  if (facts.year)
    lines.push(`${kind === 'album' ? 'First released' : 'Active from / born'}: ${facts.year}`);
  if (facts.endYear) lines.push(`Ended / died: ${facts.endYear}`);
  if (facts.area) lines.push(`Area: ${facts.area}`);
  if (facts.labels.length) lines.push(`Label: ${facts.labels.join(', ')}`);
  if (facts.genres.length) lines.push(`Genres: ${facts.genres.join(', ')}`);
  if (facts.tracks) lines.push(`Tracks: ${facts.tracks}`);
  if (facts.format) lines.push(`First edition format: ${facts.format}`);
  if (facts.editions) lines.push(`Editions listed: ${facts.editions}`);
  if (facts.disambiguation) lines.push(`Note: ${facts.disambiguation}`);
  return lines.join('\n');
}

/** Latin abbreviations a full stop does not end a sentence after. */
const ABBREVIATIONS = new Set([
  'st',
  'mr',
  'mrs',
  'ms',
  'dr',
  'jr',
  'sr',
  'vs',
  'no',
  'mt',
  'ft',
  'feat',
]);

/**
 * Where sentences end in a text: after `.`, `!`, `?` or `।` before a space, but not after an
 * initial or an abbreviation ("A. R. Rahman", "St. Louis"), not inside a chain of short dotted
 * words ("એ. એસ. દિલીપકુમાર"), and not before a lower-case letter. Positions are just past the mark.
 */
export function sentenceEnds(text: string): number[] {
  const words = [...text.matchAll(/\S+/g)].map((m) => ({
    word: m[0],
    end: (m.index ?? 0) + m[0].length,
  }));
  const short = (w: { word: string } | undefined) =>
    !!w && w.word.endsWith('.') && [...w.word].length <= 4 && !/^[a-z]/.test(w.word);
  const out: number[] = [];
  words.forEach((w, i) => {
    const mark = w.word.at(-1) ?? '';
    if (!'.!?।'.includes(mark)) return;
    const next = words[i + 1];
    if (next && /^[a-z]/.test(next.word)) return;
    if (mark === '.') {
      const bare = w.word.slice(0, -1);
      if (/^[A-Z]$/.test(bare) || ABBREVIATIONS.has(bare.toLowerCase())) return;
      // A dotted initial in any script sits next to another one: "એ. એસ.", "J. R. R."
      if (short(w) && !/^[\p{Script=Latin}]+$/u.test(bare) && (short(next) || short(words[i - 1])))
        return;
    }
    out.push(w.end);
  });
  return out;
}

/** The intro cut at the last sentence end before `max` characters (any script's full stop). */
export function excerptOf(text: string, max = EXCERPT_CHARS): string {
  const flat = text.replace(/\s*\n+\s*/g, ' ').trim();
  if (flat.length <= max) return flat;
  const head = flat.slice(0, max);
  const cut = sentenceEnds(head)
    .filter((i) => i > max / 3)
    .pop();
  return cut ? head.slice(0, cut) : `${head.replace(/\s+\S*$/, '')}…`;
}

export function musicBrainzSource(
  kind: 'album' | 'artist',
  mbid: string,
  title: string,
): AboutSource {
  return {
    id: 'musicbrainz',
    title,
    url: `https://musicbrainz.org/${kind === 'album' ? 'release-group' : 'artist'}/${mbid}`,
  };
}

export function wikipediaSource(intro: WikipediaIntro): AboutSource {
  return { id: 'wikipedia', title: intro.title, url: intro.url, language: intro.language };
}

export function wikidataSource(qid: string, title: string): AboutSource {
  return { id: 'wikidata', title, url: `https://www.wikidata.org/wiki/${qid}` };
}
