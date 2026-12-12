/**
 * The talking DJ (F85, ADR 0036): a short spoken intro before a song, written by the hub from facts
 * it already holds and spoken by the device. This module is the part both sides share: the shapes
 * of `POST /dj/intro`, when to speak (every song, every few songs, only at the start of a mix), the
 * check that an intro names no fact it was not given, and the small client. A subpath of its own
 * (`@renaissance/core/dj`) so the web shell does not carry it: it loads only when the DJ is on.
 */
import { z } from 'zod';

import { HubError } from './hub-client';
import type { Track } from './models';
import { trimTrailingSlashes } from './url';

/** How often the DJ speaks; stored in Settings (`dj.every`). */
export const djFrequencies = ['every', 'few', 'start'] as const;
export type DjFrequency = (typeof djFrequencies)[number];

/** "Every few songs" means every third. */
export const FEW_SONGS = 3;
/** At most this many intros an hour, whatever the setting (a skip-happy hour does not chatter). */
export const MAX_INTROS_PER_HOUR = 20;
/** An intro is at most two sentences and about 12 seconds spoken. */
export const MAX_INTRO_SECONDS = 12;
export const MAX_INTRO_SENTENCES = 2;
/** Words a second at a normal speaking rate; 30 words is about 12 seconds. */
export const WORDS_PER_SECOND = 2.5;
export const MAX_INTRO_WORDS = Math.floor(MAX_INTRO_SECONDS * WORDS_PER_SECOND);
export const MAX_INTRO_CHARS = 240;

export const PartOfDay = z.enum(['morning', 'afternoon', 'evening', 'night']);
export type PartOfDay = z.infer<typeof PartOfDay>;

/** The device's local hour as a part of the day (the hub's clock may be in another zone). */
export function partOfDay(hour: number): PartOfDay {
  if (hour >= 5 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 17) return 'afternoon';
  if (hour >= 17 && hour < 22) return 'evening';
  return 'night';
}

const shortText = (max: number) => z.string().trim().min(1).max(max);

/**
 * What the app sends for the song about to play: only fields it already has from the library.
 * The hub adds the song's mood words from its own tags (F77) and nothing else.
 */
export const DjIntroRequest = z.object({
  trackId: shortText(200),
  title: shortText(300),
  artist: shortText(300),
  album: shortText(300).optional(),
  year: z.number().int().min(1000).max(2999).optional(),
  genres: z.array(shortText(60)).max(3).optional(),
  /** Why the song is in this mix, in the app's words ("from your Discover picks"). */
  reason: shortText(120).optional(),
  partOfDay: PartOfDay.optional(),
  language: z.enum(['en', 'gu']),
});
export type DjIntroRequest = z.infer<typeof DjIntroRequest>;

/** Why the answer is the template and not the model's words. */
export const DjFallbackReason = z.enum([
  'no_key',
  'budget',
  'daily_limit',
  'error',
  'not_recorded',
  'refusal',
  'ungrounded',
  'truncated',
]);
export type DjFallbackReason = z.infer<typeof DjFallbackReason>;

export const DjIntro = z.object({
  /** The template can be long for a long title, artist and album (300 characters each). */
  text: z.string().min(1).max(1200),
  language: z.enum(['en', 'gu']),
  /** `model` (live or recorded) or `template` ("Up next, <title> by <artist> …"). */
  source: z.enum(['model', 'template']),
  /** True when the hub had this song and context's intro already and called nothing. */
  cached: z.boolean(),
  reason: DjFallbackReason.optional(),
});
export type DjIntro = z.infer<typeof DjIntro>;

/** The request for a library song: title, artist, album, year and up to three genres. */
export function introRequest(
  track: Track,
  options: { language: 'en' | 'gu'; hour?: number; reason?: string },
): DjIntroRequest {
  const clip = (s: string, max: number) => s.trim().slice(0, max);
  const request: DjIntroRequest = {
    trackId: track.id,
    title: clip(track.title, 300),
    artist: clip(track.artistName, 300),
    language: options.language,
  };
  const album = track.albumTitle?.trim();
  if (album) request.album = clip(album, 300);
  if (track.year !== undefined && track.year >= 1000 && track.year <= 2999)
    request.year = track.year;
  const genres = track.genres
    .map((g) => clip(g, 60))
    .filter(Boolean)
    .slice(0, 3);
  if (genres.length) request.genres = genres;
  if (options.reason?.trim()) request.reason = clip(options.reason, 120);
  if (options.hour !== undefined) request.partOfDay = partOfDay(options.hour);
  return request;
}

/** Seconds an intro takes to say, roughly; used to start it before the outgoing song ends. */
export function spokenSeconds(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return words / WORDS_PER_SECOND + 0.5;
}

/**
 * Every piece of text in the facts a sentence may quote (titles, names, genres, moods, the
 * reason), longest first; the language code and the part of the day are not quoted words.
 */
function factTexts(facts: unknown): string[] {
  const out: string[] = [];
  const walk = (value: unknown, key?: string): void => {
    if (key === 'language' || key === 'partOfDay') return;
    if (typeof value === 'string') {
      if (value.trim().length > 1) out.push(value.trim());
    } else if (Array.isArray(value)) value.forEach((v) => walk(v));
    else if (value && typeof value === 'object')
      Object.entries(value).forEach(([k, v]) => walk(v, k));
  };
  walk(facts);
  return out.sort((a, b) => b.length - a.length);
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Why an intro may not be spoken as written, or null when it may: markup, too long, more than two
 * sentences, or a figure (a year, a chart place, a count) that is not in the facts it was given.
 * The check the hub runs on the model's words before it lets them out. The facts' own words are
 * taken out first, so a title quoted as written ("Song [Remastered 2011]", "Mr. Brightside",
 * "Calvin Harris feat. Rihanna") is not markup, an extra sentence or an unknown figure.
 */
export function introProblem(
  text: string,
  facts: object,
): 'empty' | 'markup' | 'too_long' | 'unknown_figure' | null {
  const trimmed = text.trim();
  if (!trimmed) return 'empty';
  const words = trimmed.split(/\s+/).length;
  if (trimmed.length > MAX_INTRO_CHARS || words > MAX_INTRO_WORDS) return 'too_long';
  let rest = trimmed;
  for (const known of factTexts(facts))
    // Whole words only: an album "21" is not taken out of the year 2021.
    rest = rest.replace(
      new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escapeRegExp(known)}(?![\\p{L}\\p{M}\\p{N}])`, 'giu'),
      'X',
    );
  // A tag, a placeholder left unfilled or a list is not something to read aloud.
  if (/[{}<>*#[\]]/.test(rest)) return 'markup';
  const sentences = rest.split(/[.!?।]+(?:\s|$)/).filter((s) => s.trim()).length;
  if (sentences > MAX_INTRO_SENTENCES) return 'too_long';
  // Whole figures only: a "1" is not known because the year 2014 holds one. Gujarati digits are the
  // same figures written another way; "the 80s" from a year of 1984 does not pass on its own.
  const known = new Set(figuresIn(JSON.stringify(facts)));
  if (figuresIn(rest).some((f) => !known.has(f))) return 'unknown_figure';
  return null;
}

function figuresIn(text: string): string[] {
  const latin = text.replace(/[૦-૯]/g, (d) => String(d.charCodeAt(0) - 0x0ae6));
  return latin.match(/[0-9]+/g) ?? [];
}

/** Where a mix stands, for `shouldIntroduce`. */
export interface DjSchedule {
  /** Songs started since this mix began; 0 is the mix's first song. */
  songInMix: number;
  /** Songs started since the last intro; `Infinity` when none yet. */
  sinceIntro: number;
  /** Start times (ms) of intros in the last hour. */
  recent: number[];
}

export const newSchedule = (): DjSchedule => ({
  songInMix: 0,
  sinceIntro: Number.POSITIVE_INFINITY,
  recent: [],
});

/** Whether the song now starting (`schedule.songInMix`) gets an intro. */
export function shouldIntroduce(every: DjFrequency, schedule: DjSchedule, now: number): boolean {
  const lastHour = schedule.recent.filter((at) => now - at < 60 * 60_000);
  if (lastHour.length >= MAX_INTROS_PER_HOUR) return false;
  if (every === 'start') return schedule.songInMix === 0;
  if (every === 'every') return true;
  return schedule.songInMix === 0 || schedule.sinceIntro >= FEW_SONGS;
}

/** The schedule after a song started, with or without an intro. */
export function advance(schedule: DjSchedule, introduced: boolean, now: number): DjSchedule {
  return {
    songInMix: schedule.songInMix + 1,
    sinceIntro: introduced ? 1 : schedule.sinceIntro + 1,
    recent: [
      ...schedule.recent.filter((at) => now - at < 60 * 60_000),
      ...(introduced ? [now] : []),
    ],
  };
}

export interface DjClientOptions {
  url: string;
  token?: string;
  fetch?: typeof fetch;
}

export function createDjClient(options: DjClientOptions) {
  const base = trimTrailingSlashes(options.url);
  const doFetch = options.fetch ?? fetch;
  return {
    async intro(input: DjIntroRequest, signal?: AbortSignal): Promise<DjIntro> {
      const res = await doFetch(`${base}/dj/intro`, {
        method: 'POST',
        headers: {
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(input),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        let code = 'http_error';
        try {
          const body = (await res.json()) as { error?: unknown };
          if (typeof body.error === 'string') code = body.error;
        } catch {
          /* not JSON */
        }
        throw new HubError(res.status, code);
      }
      return DjIntro.parse(await res.json());
    },
  };
}
export type DjClient = ReturnType<typeof createDjClient>;
