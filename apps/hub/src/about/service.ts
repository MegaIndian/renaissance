/**
 * "About this album" and "About" an artist (F81, ADR 0021). The hub finds the item in MusicBrainz
 * (the library file's MusicBrainz id, else an exact-title search), reads the release group or artist
 * and its Wikidata item, then the Wikipedia intro in the person's language when there is one
 * (Gujarati, then Hindi, then English). The facts and the intro are cached per item and language;
 * the summary is cached beside them. With no key, no budget or no Wikipedia page, the facts block
 * and the excerpt stand alone. "Report a mistake" hides the summary for good (its hash is kept),
 * fetches the sources again and writes a new one, at most once per item every ten minutes.
 */
import type { Profile } from '@renaissance/core';
import { wikiLanguages } from '@renaissance/core/about';
import type {
  AboutAnswer,
  AboutFacts,
  AboutKind,
  AboutReason,
  AboutSource,
  AboutSourceId,
  AboutSummary,
} from '@renaissance/core/about';

import type { BudgetMeter } from '../ask/budget.js';
import type { ModelClient } from '../ask/engine.js';
import { NotRecordedError } from '../ask/recorded.js';
import type { MusicBrainzClient } from '../catalogue/musicbrainz.js';
import { MBID, releaseGroupQuery } from '../catalogue/musicbrainz.js';
import type { CacheStore } from '../db/cache.js';
import type { JellyfinItem } from '../jellyfin/library.js';
import type { Logger } from '../log.js';
import { luceneEscape, normalize, tokenOverlap } from '../text.js';
import {
  albumFacts,
  artistFacts,
  excerptOf,
  factsText,
  linksOf,
  musicBrainzSource,
  SOURCE_CHARS,
  wikidataSource,
  wikipediaSource,
} from './sources.js';
import { checkSummary, summaryHash, summaryParams } from './summary.js';
import type { SummaryInput } from './summary.js';
import type { WikimediaClient, WikipediaIntro } from './wikimedia.js';

const V = 'about:v1';
export const SOURCES_TTL_MS = 30 * 24 * 60 * 60_000;
/** Sources read while Wikipedia was unreachable are asked again the next day. */
export const PARTIAL_TTL_MS = 24 * 60 * 60_000;
export const SUMMARY_TTL_MS = 30 * 24 * 60 * 60_000;
/** A dropped or reported summary is not asked for again for a week (the model costs money). */
export const NO_SUMMARY_TTL_MS = 7 * 24 * 60 * 60_000;
export const REPORTED_TTL_MS = 365 * 24 * 60 * 60_000;
export const FIND_TTL_MS = 30 * 24 * 60 * 60_000;
export const FIND_MISS_TTL_MS = 7 * 24 * 60 * 60_000;
/** One refetch per item and language in this window, however many reports arrive. */
export const REFETCH_WINDOW_MS = 10 * 60_000;
/** A search result counts as the library's album or artist only at this score and the same name. */
export const MIN_SCORE = 90;

/** The library item the caller asked about: not theirs to see, or not that kind. */
export class AboutNotFound extends Error {
  constructor() {
    super('not found');
    this.name = 'AboutNotFound';
  }
}

/** MusicBrainz or Jellyfin did not answer (busy, down); nothing is cached, the app offers to try again. */
export class AboutUnavailable extends Error {
  readonly service: 'musicbrainz' | 'jellyfin';
  constructor(cause: unknown, service: 'musicbrainz' | 'jellyfin') {
    super('sources unavailable', { cause });
    this.name = 'AboutUnavailable';
    this.service = service;
  }
}

type LibraryItem = JellyfinItem & { ProductionYear?: number; Genres?: string[] };

export interface AboutDeps {
  musicBrainz: Pick<
    MusicBrainzClient,
    'releaseGroupAbout' | 'artistAbout' | 'searchReleaseGroups' | 'searchArtists'
  >;
  wikimedia: WikimediaClient;
  library: { item(token: string, id: string): Promise<LibraryItem | undefined> };
  cache: CacheStore;
  budget: BudgetMeter;
  client: ModelClient | undefined;
  model: string;
  log: Logger;
  now?: () => Date;
}

/** What is cached per item and language: everything but the summary. */
interface Sources {
  facts: AboutFacts;
  sources: AboutSource[];
  texts: Partial<Record<AboutSourceId, string>>;
  excerpt?: { text: string; language: string };
}

type CachedSummary = AboutSummary | { none: 'uncited' | 'reported' };

export interface AboutInput {
  profile: Profile;
  token: string;
  kind: AboutKind;
  id: string;
  language: 'en' | 'gu';
}

export function aboutService(deps: AboutDeps) {
  const { musicBrainz, wikimedia, library, cache, budget, log } = deps;
  const now = deps.now ?? (() => new Date());
  /** One fetch and one model call per item at a time, however many people open it. */
  const inFlight = new Map<string, Promise<AboutAnswer>>();

  /** The MusicBrainz id for the item asked about, or the library's own facts when there is none. */
  async function resolve(
    input: AboutInput,
  ): Promise<{ mbid: string } | { mbid?: undefined; facts: AboutFacts }> {
    const prefix = input.kind === 'album' ? 'mb:release-group:' : 'mb:artist:';
    if (input.id.startsWith('mb:')) {
      const mbid = input.id.slice(prefix.length);
      if (!input.id.startsWith(prefix) || !MBID.test(mbid)) throw new AboutNotFound();
      return { mbid };
    }
    let item: LibraryItem | undefined;
    try {
      item = await library.item(input.token, input.id);
    } catch (error) {
      throw new AboutUnavailable(error, 'jellyfin');
    }
    const type = input.kind === 'album' ? 'MusicAlbum' : 'MusicArtist';
    if (!item || item.Type !== type) throw new AboutNotFound();
    const own =
      input.kind === 'album'
        ? item.ProviderIds?.MusicBrainzReleaseGroup
        : item.ProviderIds?.MusicBrainzArtist;
    if (own && MBID.test(own)) return { mbid: own };
    const artist = item.AlbumArtist ?? item.AlbumArtists?.[0]?.Name;
    const found = await find(input.kind, item.Name, input.kind === 'album' ? artist : undefined);
    if (found) return { mbid: found };
    const facts: AboutFacts = { title: item.Name, labels: [], genres: item.Genres ?? [] };
    if (input.kind === 'album' && artist) facts.artist = artist;
    if (input.kind === 'album' && item.ProductionYear) facts.year = item.ProductionYear;
    return { facts };
  }

  /** An exact-name search, cached (a miss for a week): a file without MusicBrainz tags. */
  async function find(
    kind: AboutKind,
    title: string,
    artist: string | undefined,
  ): Promise<string | undefined> {
    const key = `${V}:find:${kind}:${normalize(title)}|${normalize(artist ?? '')}`;
    const cached = cache.get<{ mbid: string | null }>(key);
    if (cached) return cached.mbid ?? undefined;
    // A name alone is not enough: an album needs its artist, and exactly one row may fit, or
    // the note would describe another record (two bands called Nirvana, a "Greatest Hits").
    let mbid: string | undefined;
    try {
      if (kind === 'album') {
        if (!artist) return undefined;
        const rows = await musicBrainz.searchReleaseGroups(releaseGroupQuery(title, artist), 5);
        const fits = rows.filter((r) => {
          const credit = (r['artist-credit'] ?? []).map((c) => c.name).join(' ');
          return (
            ((r as { score?: number }).score ?? 0) >= MIN_SCORE &&
            normalize(r.title) === normalize(title) &&
            (tokenOverlap(artist, credit) >= 0.6 || tokenOverlap(credit, artist) >= 0.6)
          );
        });
        mbid = fits.length === 1 ? fits[0]?.id : undefined;
      } else {
        const rows = await musicBrainz.searchArtists(`artist:"${luceneEscape(title)}"`, 5);
        const fits = rows.filter(
          (r) => (r.score ?? 0) >= MIN_SCORE && normalize(r.name) === normalize(title),
        );
        mbid = fits.length === 1 ? fits[0]?.id : undefined;
      }
    } catch (error) {
      throw new AboutUnavailable(error, 'musicbrainz');
    }
    const ttl = mbid ? FIND_TTL_MS : FIND_MISS_TTL_MS;
    cache.set(key, { mbid: mbid ?? null }, ttl, now().getTime());
    return mbid;
  }

  /** The Wikipedia intro in the first language of the chain that has a page. */
  async function wikipedia(
    links: ReturnType<typeof linksOf>,
    languages: string[],
  ): Promise<{ intro?: WikipediaIntro; description?: string; partial: boolean }> {
    // Each call stands alone: a Gujarati page that times out still leaves the Hindi and English
    // ones and the description already read.
    let partial = false;
    const warn = (error: unknown) => {
      partial = true;
      log.warn(
        { kind: 'about', error: error instanceof Error ? error.message : String(error) },
        'wikimedia lookup failed; answering from what came back',
      );
    };
    let item: Awaited<ReturnType<WikimediaClient['item']>>;
    try {
      item = links.qid ? await wikimedia.item(links.qid, languages) : undefined;
    } catch (error) {
      warn(error);
    }
    const description = languages.map((l) => item?.descriptions[l]).find(Boolean);
    const withDescription = description ? { description } : {};
    for (const language of languages) {
      const title =
        item?.pages[language] ?? links.wikipedia.find((p) => p.language === language)?.title;
      if (!title) continue;
      try {
        const intro = await wikimedia.intro(language, title);
        if (intro) return { intro, ...withDescription, partial };
      } catch (error) {
        warn(error);
      }
    }
    return { ...withDescription, partial };
  }

  async function readSources(
    kind: AboutKind,
    mbid: string,
    language: 'en' | 'gu',
  ): Promise<Sources> {
    const key = `${V}:src:${kind}:${mbid}:${language}`;
    const cached = cache.get<Sources>(key);
    if (cached) return cached;
    // MusicBrainz's part is the same in every language: read once, kept beside the per-language one.
    const mbKey = `${V}:mb:${kind}:${mbid}`;
    let base = cache.get<{ facts: AboutFacts; links: ReturnType<typeof linksOf> }>(mbKey);
    if (!base) {
      try {
        if (kind === 'album') {
          const { group, editions, editionCount } = await musicBrainz.releaseGroupAbout(mbid);
          base = {
            facts: albumFacts(group, editions, editionCount),
            links: linksOf(group.relations),
          };
        } else {
          const artist = await musicBrainz.artistAbout(mbid);
          base = { facts: artistFacts(artist), links: linksOf(artist.relations) };
        }
      } catch (error) {
        throw new AboutUnavailable(error, 'musicbrainz');
      }
      cache.set(mbKey, base, SOURCES_TTL_MS, now().getTime());
    }
    const facts: AboutFacts = { ...base.facts };
    const { links } = base;
    const wiki = await wikipedia(links, wikiLanguages(language));
    if (wiki.description) facts.description = wiki.description;
    const sources: AboutSource[] = [musicBrainzSource(kind, mbid, facts.title)];
    const texts: Sources['texts'] = { musicbrainz: factsText(kind, facts) };
    const out: Sources = { facts, sources, texts };
    if (wiki.intro) {
      sources.push(wikipediaSource(wiki.intro));
      texts.wikipedia = wiki.intro.extract.slice(0, SOURCE_CHARS);
      out.excerpt = { text: excerptOf(wiki.intro.extract), language: wiki.intro.language };
    }
    if (links.qid) {
      sources.push(wikidataSource(links.qid, facts.title));
      if (wiki.description) texts.wikidata = wiki.description;
    }
    cache.set(key, out, wiki.partial ? PARTIAL_TTL_MS : SOURCES_TTL_MS, now().getTime());
    return out;
  }

  const reportedKey = (kind: AboutKind, mbid: string, language: string) =>
    `${V}:reported:${kind}:${mbid}:${language}`;
  const summaryKey = (kind: AboutKind, mbid: string, language: string) =>
    `${V}:sum:${kind}:${mbid}:${language}`;

  /** The summary from the cache, or from one model call; or why there is none. */
  async function summarise(
    input: AboutInput,
    mbid: string,
    src: Sources,
  ): Promise<{ summary: AboutSummary } | { reason: AboutReason }> {
    if (!src.texts.wikipedia) return { reason: 'no_text' };
    const key = summaryKey(input.kind, mbid, input.language);
    const reported = new Set(cache.get<string[]>(reportedKey(input.kind, mbid, input.language)));
    const cached = cache.get<CachedSummary>(key);
    if (cached && 'none' in cached) return { reason: cached.none };
    if (cached && !reported.has(cached.hash)) return { summary: cached };
    if (!deps.client || !budget.enabled()) return { reason: 'no_key' };
    const reservation = budget.reserve(input.profile.id, now());
    if (reservation === 'budget' || reservation === 'daily_limit') return { reason: reservation };
    const summaryInput: SummaryInput = {
      kind: input.kind,
      subject: `${input.kind}:${mbid}`,
      language: input.language,
      facts: src.facts,
      sources: src.texts,
    };
    let message;
    try {
      message = await deps.client.messages.create(summaryParams(deps.model, summaryInput));
    } catch (error) {
      reservation.release();
      if (error instanceof NotRecordedError) return { reason: 'not_recorded' };
      log.error(
        { kind: 'about', error: error instanceof Error ? error.message : String(error) },
        'summary call failed',
      );
      return { reason: 'error' };
    }
    budget.record(input.profile.id, message.usage, reservation, now());
    const checked = checkSummary(message, summaryInput);
    const at = now().getTime();
    if (!checked.ok) {
      log.warn({ kind: 'about', why: checked.why }, 'summary dropped by the citation check');
      cache.set(key, { none: 'uncited' }, NO_SUMMARY_TTL_MS, at);
      return { reason: 'uncited' };
    }
    const hash = summaryHash(checked.sentences);
    if (reported.has(hash)) {
      cache.set(key, { none: 'reported' }, NO_SUMMARY_TTL_MS, at);
      return { reason: 'reported' };
    }
    const summary: AboutSummary = {
      sentences: checked.sentences,
      language: input.language,
      model: deps.model,
      hash,
    };
    cache.set(key, summary, SUMMARY_TTL_MS, at);
    return { summary };
  }

  async function answer(input: AboutInput): Promise<AboutAnswer> {
    const resolved = await resolve(input);
    const fetchedAt = now().toISOString();
    if (resolved.mbid === undefined)
      return {
        kind: input.kind,
        id: input.id,
        facts: resolved.facts,
        sources: [],
        reason: 'not_found',
        fetchedAt,
      };
    const { mbid } = resolved;
    const flight = `${input.kind}:${mbid}:${input.language}`;
    const running = inFlight.get(flight);
    if (running) return { ...(await running), id: input.id };
    const work = (async (): Promise<AboutAnswer> => {
      const src = await readSources(input.kind, mbid, input.language);
      const summary = await summarise(input, mbid, src);
      const out: AboutAnswer = {
        kind: input.kind,
        id: input.id,
        facts: src.facts,
        sources: src.sources,
        fetchedAt,
        ...summary,
      };
      if (src.excerpt) out.excerpt = { ...src.excerpt, source: 'wikipedia' };
      return out;
    })();
    inFlight.set(flight, work);
    try {
      return await work;
    } finally {
      inFlight.delete(flight);
    }
  }

  return {
    get: answer,
    /**
     * "Report a mistake" on the summary named by `hash`: that text is never shown again for this
     * item and language; the sources are fetched again and a new summary written (once per item in
     * ten minutes; a second report in the window only hides).
     */
    async report(input: AboutInput & { hash: string }): Promise<AboutAnswer> {
      const resolved = await resolve(input);
      if (resolved.mbid === undefined) return answer(input);
      const { mbid } = resolved;
      const at = now().getTime();
      // Only the summary shown can be reported: a made-up hash changes nothing.
      const current = cache.get<CachedSummary>(summaryKey(input.kind, mbid, input.language));
      if (!current || 'none' in current || current.hash !== input.hash) return answer(input);
      const rKey = reportedKey(input.kind, mbid, input.language);
      const reported = new Set(cache.get<string[]>(rKey));
      reported.add(input.hash);
      cache.set(rKey, [...reported].slice(-50), REPORTED_TTL_MS, at);
      log.info({ kind: 'about', subject: `${input.kind}:${mbid}` }, 'summary reported');
      const windowKey = `${V}:refetch:${input.kind}:${mbid}:${input.language}`;
      if (cache.get<boolean>(windowKey)) {
        cache.set(
          summaryKey(input.kind, mbid, input.language),
          { none: 'reported' },
          NO_SUMMARY_TTL_MS,
          at,
        );
        return answer(input);
      }
      cache.set(windowKey, true, REFETCH_WINDOW_MS, at);
      cache.delete(`${V}:src:${input.kind}:${mbid}:${input.language}`);
      cache.delete(`${V}:mb:${input.kind}:${mbid}`);
      cache.delete(summaryKey(input.kind, mbid, input.language));
      return answer(input);
    },
  };
}
export type AboutService = ReturnType<typeof aboutService>;
