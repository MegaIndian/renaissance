/**
 * One Message Batches request per song (F77 model fill-in, ADR 0018): the song's metadata and, when
 * Jellyfin has them, the start of its lyrics, answered as strict JSON. The model may only describe
 * the song it was shown; the answer is checked against `ModelAnswer` before anything is stored.
 */
import { MOOD_WORDS } from '@renaissance/core';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';

import type { ModelTags } from './store.js';

/** Lyrics sent per song, in characters: enough for language, mood and explicitness. */
export const LYRICS_CHARS = 1_500;
/**
 * The answer is about 60 tokens and thinking is off, so this is room to spare; it is also the
 * ceiling the price before sending assumes, so a run can never cost more than its estimate's output.
 */
export const MAX_TOKENS = 400;

/** Claude Haiku 5.5 through the Batch API (half the standard price), US dollars per token. */
export const BATCH_PRICE = { input: 0.05 / 1_000_000, output: 0.25 / 1_000_000 };

/** What the model answers for one song; anything else is counted as malformed. */
export const ModelAnswer = z
  .object({
    moods: z.array(z.enum(MOOD_WORDS)).max(3),
    energy: z.number().min(0).max(1),
    /** First year of the decade, e.g. 1990; null when there is nothing to go on. */
    era: z.number().int().min(1900).max(2100).nullable(),
    /** ISO 639-1 code of the sung language; null for an instrumental or when unsure. */
    language: z
      .string()
      .regex(/^[a-z]{2}$/)
      .nullable(),
    vocal: z.enum(['vocal', 'instrumental']),
    explicit: z.boolean(),
  })
  .strict();
export type ModelAnswer = z.infer<typeof ModelAnswer>;

const FORMAT = zodOutputFormat(ModelAnswer);

export const ENRICH_SYSTEM = [
  'You tag one song from a music library for a mood-based player.',
  `moods: up to three of ${MOOD_WORDS.join(', ')}, strongest first; an empty list when none fits.`,
  'energy: 0 for calm to 1 for intense.',
  'era: the first year of the decade the recording comes from (1990 for the nineties); null if unknown.',
  'language: the ISO 639-1 code of the sung language; null for an instrumental or when unsure.',
  'vocal: "instrumental" only when nobody sings; explicit: true only for explicit lyrics.',
  'Judge from the metadata and lyrics given. Answer with the JSON object only.',
].join(' ');

export interface EnrichSong {
  id: string;
  title: string;
  artist: string;
  album?: string | undefined;
  year?: number | undefined;
  genres?: string[] | undefined;
  lyrics?: string | undefined;
}

export function songPrompt(song: EnrichSong): string {
  const lines = [
    `Title: ${song.title}`,
    `Artist: ${song.artist || '-'}`,
    song.album ? `Album: ${song.album}` : '',
    song.year ? `Year: ${song.year}` : '',
    song.genres?.length ? `Genres: ${song.genres.join(', ')}` : '',
    song.lyrics
      ? `Lyrics (start):\n${song.lyrics.slice(0, LYRICS_CHARS)}`
      : 'Lyrics: none on the server',
  ];
  return lines.filter(Boolean).join('\n');
}

/**
 * The `params` of one batch request: Haiku, thinking off (a lookup, not a puzzle, and thinking
 * tokens would be billed past the cap's estimate), low effort, a strict JSON answer.
 */
export function batchParams(model: string, song: EnrichSong) {
  return {
    model,
    max_tokens: MAX_TOKENS,
    thinking: { type: 'disabled' as const },
    system: ENRICH_SYSTEM,
    messages: [{ role: 'user' as const, content: songPrompt(song) }],
    output_config: {
      effort: 'low' as const,
      format: { type: 'json_schema' as const, schema: FORMAT.schema },
    },
  };
}

/**
 * A cautious price for one request before it is sent: about 3 characters a token in, and every
 * output token `MAX_TOKENS` allows, the most the request can be billed for.
 */
export function estimateUsd(song: EnrichSong): number {
  const input = Math.ceil((ENRICH_SYSTEM.length + songPrompt(song).length) / 3);
  return input * BATCH_PRICE.input + MAX_TOKENS * BATCH_PRICE.output;
}

export function costUsd(usage: {
  input_tokens?: number | undefined;
  output_tokens?: number | undefined;
}): number {
  return (
    (usage.input_tokens ?? 0) * BATCH_PRICE.input + (usage.output_tokens ?? 0) * BATCH_PRICE.output
  );
}

/** The stored shape: nulls dropped, so the website tags' merge reads "not known". */
export function toTags(answer: ModelAnswer): ModelTags {
  return {
    moods: answer.moods,
    energy: answer.energy,
    ...(answer.era !== null ? { era: answer.era } : {}),
    ...(answer.language !== null ? { language: answer.language } : {}),
    vocal: answer.vocal,
    explicit: answer.explicit,
  };
}
