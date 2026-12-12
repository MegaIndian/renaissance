/**
 * Recorded summaries for "About" (`RENAISSANCE_ABOUT_RECORDED=<dir>`, F81): a model client that
 * replays `write_about` calls from JSON fixtures, so tests, e2e and a judge see the summary, its
 * citations, the citation check and "Report a mistake" with no key and no model.
 *
 * A fixture is keyed by subject (`album:<mbid>`, `artist:<mbid>`, or `album:*` / `artist:*` for any)
 * and language (`en`, `gu`, or `*`); the most specific match wins. A sentence may quote the call's
 * own data with `{{facts.title}}`, `{{facts.artist}}`, `{{facts.year}}` (any field of the facts)
 * or `{{wikipedia.first}}` (the first sentence of the Wikipedia intro), so the wildcard fixtures
 * work against any library without inventing anything; a sentence whose field is missing is left
 * out. `"error"` in place of `response` replays a failed call.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';

import type { ModelClient } from '../ask/engine.js';
import { NotRecordedError, RecordedFailure } from '../ask/recorded.js';
import { RECORDED_MODEL } from '../ask/recorded.js';
import { sentenceEnds } from './sources.js';
import { WRITE_ABOUT } from './summary.js';

export { RECORDED_MODEL };

export const AboutFixture = z.object({
  subject: z.string().regex(/^(album|artist):([0-9a-f-]{36}|\*)$/),
  language: z.enum(['en', 'gu', '*']).default('*'),
  note: z.string().optional(),
  error: z.string().optional(),
  response: z
    .object({
      sentences: z.array(z.object({ text: z.string(), sources: z.array(z.string()) })),
      usage: z
        .object({
          input_tokens: z.number().int().nonnegative(),
          output_tokens: z.number().int().nonnegative(),
          cache_read_input_tokens: z.number().int().nonnegative().optional(),
        })
        .default({ input_tokens: 1800, output_tokens: 220 }),
    })
    .optional(),
});
export type AboutFixture = z.infer<typeof AboutFixture>;

const keyOf = (subject: string, language: string) => `${subject}|${language}`;

export function loadAboutFixtures(
  dir: string,
  onBad: (file: string, why: string) => void = () => undefined,
): Map<string, AboutFixture> {
  const out = new Map<string, AboutFixture>();
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()) {
    try {
      const parsed = AboutFixture.safeParse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
      if (!parsed.success) {
        onBad(file, parsed.error.issues.map((i) => i.path.join('.') || i.message).join(', '));
        continue;
      }
      out.set(keyOf(parsed.data.subject, parsed.data.language), parsed.data);
    } catch (error) {
      onBad(file, error instanceof Error ? error.message : String(error));
    }
  }
  return out;
}

/** The tagged blocks of the summary message, as `summaryMessage` wrote them. */
export function readSummaryFrame(params: Anthropic.MessageCreateParamsNonStreaming): {
  subject: string;
  language: string;
  facts: Record<string, unknown>;
  wikipedia: string | undefined;
} {
  const first = params.messages[0];
  const text = typeof first?.content === 'string' ? first.content : '';
  const unescape = (s: string) => s.replace(/&lt;/g, '<');
  const subject = /<subject>([\s\S]*?)<\/subject>/.exec(text)?.[1] ?? '';
  const language = /<language>([\s\S]*?)<\/language>/.exec(text)?.[1] ?? '';
  const raw = unescape(/<facts>([\s\S]*?)<\/facts>/.exec(text)?.[1] ?? '{}');
  let facts: Record<string, unknown>;
  try {
    facts = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    facts = {};
  }
  const wiki = /<source id="wikipedia">\n([\s\S]*?)\n<\/source>/.exec(text)?.[1];
  return {
    subject: unescape(subject),
    language,
    facts,
    wikipedia: wiki === undefined ? undefined : unescape(wiki),
  };
}

/** The first sentence of a text (Latin or Devanagari full stop, initials kept together). */
export function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const end = sentenceEnds(flat)[0];
  return (end ? flat.slice(0, end) : flat).trim();
}

/** `{{facts.year}}` → the value; undefined when any field is missing. */
export function fill(
  template: string,
  data: { facts: Record<string, unknown>; wikipedia: string | undefined },
): string | undefined {
  let missing = false;
  const out = template.replace(/\{\{([a-z]+)\.([A-Za-z]+)\}\}/g, (_m, scope: string, field) => {
    if (scope === 'wikipedia' && field === 'first' && data.wikipedia)
      return firstSentence(data.wikipedia);
    const value = scope === 'facts' ? data.facts[field as string] : undefined;
    if (Array.isArray(value) && value.length) return value.join(', ');
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    missing = true;
    return '';
  });
  return missing ? undefined : out;
}

export function recordedAboutClient(fixtures: Map<string, AboutFixture>): ModelClient {
  let turn = 0;
  return {
    messages: {
      async create(params) {
        const frame = readSummaryFrame(params);
        const kind = frame.subject.split(':')[0] ?? '';
        const fixture =
          fixtures.get(keyOf(frame.subject, frame.language)) ??
          fixtures.get(keyOf(frame.subject, '*')) ??
          fixtures.get(keyOf(`${kind}:*`, frame.language)) ??
          fixtures.get(keyOf(`${kind}:*`, '*'));
        if (!fixture) throw new NotRecordedError();
        if (fixture.error) throw new RecordedFailure(fixture.error);
        const response = fixture.response ?? {
          sentences: [],
          usage: { input_tokens: 1800, output_tokens: 220 },
        };
        turn += 1;
        const sentences = response.sentences.flatMap((s) => {
          const text = fill(s.text, frame);
          return text === undefined ? [] : [{ text, sources: s.sources }];
        });
        return {
          id: `msg_recorded_about_${turn}`,
          type: 'message',
          role: 'assistant',
          model: RECORDED_MODEL,
          content: [
            {
              type: 'tool_use',
              id: `toolu_recorded_about_${turn}`,
              name: WRITE_ABOUT.name,
              input: { sentences },
            },
          ],
          stop_reason: 'tool_use',
          stop_sequence: null,
          usage: {
            input_tokens: response.usage.input_tokens,
            output_tokens: response.usage.output_tokens,
            cache_read_input_tokens: response.usage.cache_read_input_tokens ?? 0,
            cache_creation_input_tokens: 0,
          },
        } as unknown as Anthropic.Message;
      },
    },
  };
}
