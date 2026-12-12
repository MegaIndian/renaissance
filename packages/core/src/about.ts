/**
 * "About this album" and "About" an artist (F81, ADR 0021): the facts the hub read from MusicBrainz,
 * the Wikipedia intro it found (in the person's language when there is one), and, when the model is
 * on, a short summary in which every sentence names the sources it came from. A subpath of its own
 * (`@renaissance/core/about`) so the web shell does not carry it.
 */
import { z } from 'zod';

import { HubError } from './hub-client';
import { trimTrailingSlashes } from './url';

export const AboutKind = z.enum(['album', 'artist']);
export type AboutKind = z.infer<typeof AboutKind>;

/** Where a fact or a sentence came from. The ids are the ones a summary sentence cites. */
export const AboutSourceId = z.enum(['musicbrainz', 'wikipedia', 'wikidata']);
export type AboutSourceId = z.infer<typeof AboutSourceId>;

export const AboutSource = z.object({
  id: AboutSourceId,
  /** What the link opens: "Kind of Blue" on Wikipedia, the release group on MusicBrainz. */
  title: z.string(),
  url: z.url(),
  /** The language of the page (`gu`, `hi`, `en`); MusicBrainz and Wikidata have none. */
  language: z.string().optional(),
});
export type AboutSource = z.infer<typeof AboutSource>;

/** The facts block: what MusicBrainz (and the library, when MusicBrainz has nothing) says. */
export const AboutFacts = z.object({
  title: z.string(),
  /** The album's credited artist; absent for an artist. */
  artist: z.string().optional(),
  /** First release year (album), or the year an artist began. */
  year: z.number().int().optional(),
  /** The year an artist ended (a band that split, a person who died). */
  endYear: z.number().int().optional(),
  /** "Album", "EP", "Soundtrack" (album); "Person", "Group" (artist). */
  type: z.string().optional(),
  labels: z.array(z.string()),
  genres: z.array(z.string()),
  /** Country or area (artist). */
  area: z.string().optional(),
  /** MusicBrainz's own note that tells two names apart ("Indian composer"). */
  disambiguation: z.string().optional(),
  /** Tracklist notes (album): the usual track count, the first edition's format, the editions. */
  tracks: z.number().int().optional(),
  format: z.string().optional(),
  editions: z.number().int().optional(),
  /** Wikidata's one-line description, in the page's language. */
  description: z.string().optional(),
});
export type AboutFacts = z.infer<typeof AboutFacts>;

export const AboutSentence = z.object({
  text: z.string().min(1),
  /** The source ids this sentence came from; never empty (the hub drops a summary otherwise). */
  sources: z.array(AboutSourceId).min(1),
});
export type AboutSentence = z.infer<typeof AboutSentence>;

export const AboutSummary = z.object({
  sentences: z.array(AboutSentence).min(1),
  language: z.enum(['en', 'gu']),
  /** The model id that wrote it, or `recorded`. */
  model: z.string(),
  /** Stable id of this text: "Report a mistake" names it, so the same text is never shown again. */
  hash: z.string(),
});
export type AboutSummary = z.infer<typeof AboutSummary>;

/**
 * Why there is no summary: `no_key` (the assistant is off), `budget`, `daily_limit`, `no_text`
 * (no Wikipedia page to summarise), `uncited` (the model wrote a sentence without a source, or a
 * year no source holds, so the hub dropped it), `reported` (someone reported this text), `error`,
 * `not_recorded`, `not_found` (MusicBrainz does not know the item).
 */
export const AboutReason = z.enum([
  'no_key',
  'budget',
  'daily_limit',
  'no_text',
  'uncited',
  'reported',
  'error',
  'not_recorded',
  'not_found',
]);
export type AboutReason = z.infer<typeof AboutReason>;

export const AboutAnswer = z.object({
  kind: AboutKind,
  /** The id asked about: a library id, or `mb:release-group:<id>` / `mb:artist:<id>`. */
  id: z.string(),
  facts: AboutFacts,
  /** The Wikipedia intro, cut at a sentence; shown in place of a summary. */
  excerpt: z
    .object({ text: z.string(), language: z.string(), source: z.literal('wikipedia') })
    .optional(),
  summary: AboutSummary.optional(),
  reason: AboutReason.optional(),
  sources: z.array(AboutSource),
  fetchedAt: z.iso.datetime(),
});
export type AboutAnswer = z.infer<typeof AboutAnswer>;

/** A library id (Jellyfin's 32 hex, or any plain id) or a MusicBrainz catalogue id. */
export const ABOUT_ID = /^([A-Za-z0-9-]{1,64}|mb:(release-group|artist):[0-9a-f-]{36})$/;

/** What an Ask `explain` answer points at (`result.about`): the same note the pages show. */
export const AboutTarget = z.object({ kind: AboutKind, id: z.string().regex(ABOUT_ID) });
export type AboutTarget = z.infer<typeof AboutTarget>;

/** Wikipedia languages to try, best first: Gujarati readers get Gujarati, then Hindi, then English. */
export function wikiLanguages(language: 'en' | 'gu'): string[] {
  return language === 'gu' ? ['gu', 'hi', 'en'] : ['en'];
}

/** Gujarati (૦–૯) and Devanagari (०–९) digits as Latin ones, so years compare across languages. */
export function latinDigits(text: string): string {
  return text.replace(/[૦-૯०-९]/g, (d) => {
    const code = d.charCodeAt(0);
    return String(code - (code >= 0x0ae6 ? 0x0ae6 : 0x0966));
  });
}

/** Four-digit years (1800–2099) in a text, in any of the three digit sets. */
export function yearsIn(text: string): string[] {
  return [...latinDigits(text).matchAll(/(?<!\d)(1[89]\d\d|20\d\d)(?!\d)/g)].map((m) => m[1]!);
}

export type CitationProblem =
  | { index: number; problem: 'no_source' }
  | { index: number; problem: 'unknown_source'; source: string }
  | { index: number; problem: 'year_not_in_sources'; year: string };

/**
 * The citation check: every sentence names at least one source that was given, and every year in
 * it is in the text of a source it names. Anything else is a problem, and one problem drops the
 * whole summary (the facts and the excerpt stand instead).
 */
export function citationProblems(
  sentences: { text: string; sources: readonly string[] }[],
  sourceTexts: Partial<Record<string, string>>,
): CitationProblem[] {
  const problems: CitationProblem[] = [];
  sentences.forEach((s, index) => {
    if (s.sources.length === 0) {
      problems.push({ index, problem: 'no_source' });
      return;
    }
    const known = (id: string) =>
      (AboutSourceId.options as readonly string[]).includes(id) &&
      Object.hasOwn(sourceTexts, id) &&
      typeof sourceTexts[id] === 'string';
    const unknown = s.sources.find((id) => !known(id));
    if (unknown !== undefined) {
      problems.push({ index, problem: 'unknown_source', source: unknown });
      return;
    }
    const cited = new Set(s.sources.flatMap((id) => yearsIn(sourceTexts[id] ?? '')));
    const year = yearsIn(s.text).find((y) => !cited.has(y));
    if (year) problems.push({ index, problem: 'year_not_in_sources', year });
  });
  return problems;
}

export interface AboutClientOptions {
  url: string;
  token?: string;
  fetch?: typeof fetch;
}

export function createAboutClient(options: AboutClientOptions) {
  const base = trimTrailingSlashes(options.url);
  const doFetch = options.fetch ?? fetch;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.token) headers.authorization = `Bearer ${options.token}`;

  async function call(path: string, init: RequestInit, signal?: AbortSignal) {
    const res = await doFetch(`${base}${path}`, {
      ...init,
      headers,
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      let code = 'http_error';
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === 'string') code = body.error;
      } catch {
        /* not JSON: the generic code stands */
      }
      throw new HubError(res.status, code);
    }
    return AboutAnswer.parse(await res.json());
  }
  const path = (kind: AboutKind, id: string, language: 'en' | 'gu', tail = '') =>
    `/about/${kind}/${encodeURIComponent(id)}${tail}?language=${language}`;

  return {
    /** `GET /about/:kind/:id`: the cached answer, or a fresh one. */
    get(
      kind: AboutKind,
      id: string,
      language: 'en' | 'gu',
      signal?: AbortSignal,
    ): Promise<AboutAnswer> {
      return call(path(kind, id, language), { method: 'GET' }, signal);
    },
    /** "Report a mistake": hides the summary named by `hash`, fetches the sources again. */
    report(kind: AboutKind, id: string, language: 'en' | 'gu', hash: string): Promise<AboutAnswer> {
      return call(path(kind, id, language, `/report/${encodeURIComponent(hash)}`), {
        method: 'POST',
      });
    },
  };
}
export type AboutClient = ReturnType<typeof createAboutClient>;
