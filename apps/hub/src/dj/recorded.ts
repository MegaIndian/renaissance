/**
 * Recorded DJ intros (F85): with `RENAISSANCE_ASK_RECORDED=<dir>`, the intros come from
 * `<dir>/dj/*.json` instead of the model, with or without a key, so tests, e2e and a judge hear the
 * whole path (facts, the grounding check, the cache, the budget) with no model. A fixture matches a
 * song by title (and artist and language, when given) after `normalize`; `"title": "*"` matches any song no other
 * fixture does. Its `text` may name the facts the hub sent as `{title}`, `{artist}`, `{album}`,
 * `{year}`, `{mood}`, `{genre}`, `{reason}` and `{partOfDay}`, so one set works against any library.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';

import type { ModelClient } from '../ask/engine.js';
import { NotRecordedError, RECORDED_MODEL, RecordedFailure } from '../ask/recorded.js';
import { normalize } from '../text.js';
import type { IntroFacts } from './intro.js';

export const DjFixture = z.object({
  /** The song's title, or `*` for any song. */
  title: z.string().min(1),
  artist: z.string().min(1).optional(),
  /** Only for intros in this language; none matches both. */
  language: z.enum(['en', 'gu']).optional(),
  note: z.string().optional(),
  /** Replays a failed call instead of an answer. */
  error: z.string().optional(),
  stop_reason: z.enum(['end_turn', 'refusal', 'max_tokens']).default('end_turn'),
  text: z.string().default(''),
  usage: z
    .object({
      input_tokens: z.number().int().nonnegative(),
      output_tokens: z.number().int().nonnegative(),
      cache_read_input_tokens: z.number().int().nonnegative().optional(),
    })
    .default({ input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 380 }),
});
export type DjFixture = z.infer<typeof DjFixture>;

/** Every `*.json` in the folder; a missing folder is no fixtures, a bad file is reported and skipped. */
export function loadDjFixtures(
  dir: string,
  onBad: (file: string, why: string) => void = () => undefined,
): DjFixture[] {
  if (!existsSync(dir)) return [];
  const out: DjFixture[] = [];
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()) {
    try {
      const parsed = DjFixture.safeParse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
      if (parsed.success) out.push(parsed.data);
      else onBad(file, parsed.error.issues.map((i) => i.path.join('.') || i.message).join(', '));
    } catch (error) {
      onBad(file, error instanceof Error ? error.message : String(error));
    }
  }
  return out;
}

/** The facts the intro service framed, read back out of the user turn. */
export function readFacts(params: Anthropic.MessageCreateParamsNonStreaming): IntroFacts | null {
  const first = params.messages[0];
  const text = typeof first?.content === 'string' ? first.content : '';
  const body = /<facts>([\s\S]*)<\/facts>/.exec(text)?.[1];
  if (!body) return null;
  try {
    return JSON.parse(body.replace(/&lt;/g, '<')) as IntroFacts;
  } catch {
    return null;
  }
}

export function fillFacts(text: string, facts: IntroFacts): string {
  const values: Record<string, string | undefined> = {
    title: facts.title,
    artist: facts.artist,
    album: facts.album,
    year: facts.year === undefined ? undefined : String(facts.year),
    mood: facts.moods?.[0],
    genre: facts.genres?.[0],
    reason: facts.reason,
    partOfDay: facts.partOfDay,
  };
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
}

export function recordedDjClient(fixtures: DjFixture[]): ModelClient {
  let turn = 0;
  const pick = (facts: IntroFacts): DjFixture | undefined =>
    fixtures.find(
      (f) =>
        f.title !== '*' &&
        normalize(f.title) === normalize(facts.title) &&
        (!f.artist || normalize(f.artist) === normalize(facts.artist)) &&
        (!f.language || f.language === facts.language),
    ) ?? fixtures.find((f) => f.title === '*' && (!f.language || f.language === facts.language));
  return {
    messages: {
      async create(params) {
        const facts = readFacts(params);
        const fixture = facts ? pick(facts) : undefined;
        if (!facts || !fixture) throw new NotRecordedError();
        if (fixture.error) throw new RecordedFailure(fixture.error);
        turn += 1;
        return {
          id: `msg_recorded_dj_${turn}`,
          type: 'message',
          role: 'assistant',
          model: RECORDED_MODEL,
          content: [{ type: 'text', text: fillFacts(fixture.text, facts), citations: null }],
          stop_reason: fixture.stop_reason,
          stop_sequence: null,
          usage: {
            input_tokens: fixture.usage.input_tokens,
            output_tokens: fixture.usage.output_tokens,
            cache_read_input_tokens: fixture.usage.cache_read_input_tokens ?? 0,
            cache_creation_input_tokens: 0,
          },
        } as unknown as Anthropic.Message;
      },
    },
  };
}
