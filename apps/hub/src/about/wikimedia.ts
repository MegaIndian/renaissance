/**
 * Wikidata and Wikipedia for "About" (F81, ADR 0021): which Wikipedia pages a Wikidata item has
 * (Gujarati, Hindi, English), its one-line description, and the intro of the best page as plain
 * text. Wikimedia asks API clients for a User-Agent that names the app and a contact, and for calls
 * made one after another rather than in parallel; the hub sends the same User-Agent as to
 * MusicBrainz and spaces its calls through a limiter of their own.
 */
import { httpJson } from '../http.js';
import type { Fetch } from '../http.js';
import { createRateLimiter } from '../catalogue/rate-limiter.js';
import type { RateLimiter } from '../catalogue/rate-limiter.js';

export const WIKIDATA_URL = 'https://www.wikidata.org';
/** Spacing between Wikimedia calls: a few a second, one at a time. */
export const WIKIMEDIA_INTERVAL_MS = 250;
/** A Wikidata item id. */
export const QID = /^Q[1-9]\d{0,11}$/;
/** The Wikipedia languages the hub reads; anything else in a MusicBrainz link is ignored. */
const LANGUAGES = new Set(['gu', 'hi', 'en']);

export interface WikidataItem {
  /** Page titles by language (`gu`, `hi`, `en`), for the languages asked. */
  pages: Partial<Record<string, string>>;
  /** The item's one-line description by language. */
  descriptions: Partial<Record<string, string>>;
}

export interface WikipediaIntro {
  language: string;
  title: string;
  url: string;
  /** The article's intro as plain text. */
  extract: string;
}

/** `https://www.wikidata.org/wiki/Q283221` → `Q283221`. */
export function qidFrom(url: string): string | undefined {
  const m = /^https?:\/\/(?:www\.)?wikidata\.org\/wiki\/(Q\d+)$/.exec(url.trim());
  return m && QID.test(m[1]!) ? m[1] : undefined;
}

/** `https://gu.wikipedia.org/wiki/Title` → `{ language: 'gu', title: 'Title' }`. */
export function wikipediaPageFrom(url: string): { language: string; title: string } | undefined {
  const m = /^https?:\/\/([a-z]{2,3})\.wikipedia\.org\/wiki\/(.+)$/.exec(url.trim());
  if (!m || !LANGUAGES.has(m[1]!)) return undefined;
  try {
    return { language: m[1]!, title: decodeURIComponent(m[2]!).replace(/_/g, ' ') };
  } catch {
    return undefined;
  }
}

export function wikimediaClient(options: {
  userAgent: string;
  fetch?: Fetch;
  limiter?: RateLimiter;
  /** Tests point these at nothing real; the hub never changes them. */
  wikidataUrl?: string;
  wikipediaUrl?: (language: string) => string;
}) {
  const doFetch = options.fetch ?? fetch;
  const limiter = options.limiter ?? createRateLimiter(WIKIMEDIA_INTERVAL_MS, { maxQueue: 32 });
  const wikidata = options.wikidataUrl ?? WIKIDATA_URL;
  const wikipedia =
    options.wikipediaUrl ?? ((language: string) => `https://${language}.wikipedia.org`);
  const headers = { 'user-agent': options.userAgent, 'api-user-agent': options.userAgent };

  function get<T>(service: string, url: URL): Promise<T> {
    return limiter.schedule(
      async () =>
        (await httpJson<T>(service, url.toString(), { headers, timeoutMs: 10_000 }, doFetch)).body,
      { key: url.toString() },
    );
  }

  return {
    /** The item's Wikipedia page titles and descriptions in `languages`; undefined when it has none. */
    async item(qid: string, languages: string[]): Promise<WikidataItem | undefined> {
      if (!QID.test(qid)) throw new Error('not a Wikidata id');
      const langs = languages.filter((l) => LANGUAGES.has(l));
      const url = new URL(`${wikidata}/w/api.php`);
      url.searchParams.set('action', 'wbgetentities');
      url.searchParams.set('ids', qid);
      url.searchParams.set('props', 'sitelinks|descriptions');
      url.searchParams.set('sitefilter', langs.map((l) => `${l}wiki`).join('|'));
      url.searchParams.set('languages', langs.join('|'));
      url.searchParams.set('format', 'json');
      const body = await get<{
        entities?: Record<
          string,
          {
            sitelinks?: Record<string, { title?: string }>;
            descriptions?: Record<string, { value?: string }>;
            missing?: string;
          }
        >;
      }>('wikidata', url);
      const entity = body.entities?.[qid];
      if (!entity || entity.missing !== undefined) return undefined;
      const pages: WikidataItem['pages'] = {};
      const descriptions: WikidataItem['descriptions'] = {};
      for (const l of langs) {
        const title = entity.sitelinks?.[`${l}wiki`]?.title;
        if (title) pages[l] = title;
        const description = entity.descriptions?.[l]?.value;
        if (description) descriptions[l] = description;
      }
      return { pages, descriptions };
    },
    /** The intro of one Wikipedia page as plain text; undefined for a missing or disambiguation page. */
    async intro(language: string, title: string): Promise<WikipediaIntro | undefined> {
      if (!LANGUAGES.has(language)) return undefined;
      const url = new URL(`${wikipedia(language)}/w/api.php`);
      url.searchParams.set('action', 'query');
      url.searchParams.set('prop', 'extracts|info|pageprops');
      url.searchParams.set('exintro', '1');
      url.searchParams.set('explaintext', '1');
      url.searchParams.set('redirects', '1');
      url.searchParams.set('inprop', 'url');
      url.searchParams.set('ppprop', 'disambiguation');
      url.searchParams.set('titles', title);
      url.searchParams.set('format', 'json');
      url.searchParams.set('formatversion', '2');
      const body = await get<{
        query?: {
          pages?: {
            title?: string;
            missing?: boolean;
            extract?: string;
            fullurl?: string;
            pageprops?: { disambiguation?: string };
          }[];
        };
      }>('wikipedia', url);
      const page = body.query?.pages?.[0];
      if (!page || page.missing || page.pageprops?.disambiguation !== undefined) return undefined;
      const extract = page.extract?.trim();
      if (!extract || !page.fullurl || !/^https:\/\//.test(page.fullurl)) return undefined;
      return { language, title: page.title ?? title, url: page.fullurl, extract };
    },
  };
}
export type WikimediaClient = ReturnType<typeof wikimediaClient>;
