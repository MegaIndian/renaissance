/**
 * The recorded-answers mode (`RENAISSANCE_ASK_RECORDED=<dir>`): a model client that replays tool-call
 * turns from JSON fixtures keyed by utterance, so tests, e2e and a judge run the whole Ask path
 * (grounding, tools, cards, undo, budget) with no key and no model. The engine cannot tell it from
 * the real client: it sees the same request and gets back a `Message` of the same shape.
 *
 * A fixture names ids by a path into the `<context>` the hub built for this call, never by value,
 * so one fixture set works against any library: `"$library.tracks.0.id"` is the first library
 * track the instant layer found, `"$catalogue.songs.0.catalogueId"` the first catalogue song. A
 * literal id is replayed as written (an invented id, to show the hub refusing it).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';

import { normalize } from '../text.js';
import type { ModelClient } from './engine.js';

/** The model id a recorded answer reports; priced like the intent model's fallback (Opus). */
export const RECORDED_MODEL = 'recorded';

const Block = z.union([
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({
    type: z.literal('tool_use'),
    name: z.string(),
    /** An object as the API sends; anything else replays a malformed call. */
    input: z.unknown(),
  }),
]);

export const Fixture = z.object({
  /** The words typed; matched after `normalize` (case, punctuation and spacing do not count). */
  utterance: z.string().min(1),
  /** More ways to say it (another language, another spelling). */
  aliases: z.array(z.string().min(1)).optional(),
  /** What the fixture shows, for whoever reads the folder. */
  note: z.string().optional(),
  /** Replays a failed call (the API down, overloaded) instead of an answer. */
  error: z.string().optional(),
  response: z
    .object({
      stop_reason: z.enum(['end_turn', 'tool_use', 'refusal', 'max_tokens']).default('tool_use'),
      content: z.array(Block).default([]),
      usage: z
        .object({
          input_tokens: z.number().int().nonnegative(),
          output_tokens: z.number().int().nonnegative(),
          cache_read_input_tokens: z.number().int().nonnegative().optional(),
          cache_creation_input_tokens: z.number().int().nonnegative().optional(),
        })
        .default({ input_tokens: 2000, output_tokens: 120 }),
    })
    .optional(),
});
export type Fixture = z.infer<typeof Fixture>;

/** No fixture for these words: the engine says so instead of pretending the model answered. */
export class NotRecordedError extends Error {
  constructor() {
    super('no recorded answer for these words');
    this.name = 'NotRecordedError';
  }
}

/** A recorded `error` fixture: the call failed the way a live one can. */
export class RecordedFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecordedFailure';
  }
}

/** Reads every `*.json` in the folder; a file that does not parse is reported and skipped. */
export function loadFixtures(
  dir: string,
  onBad: (file: string, why: string) => void = () => undefined,
): Map<string, Fixture> {
  const byWords = new Map<string, Fixture>();
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()) {
    let parsed: Fixture;
    try {
      const result = Fixture.safeParse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
      if (!result.success) {
        onBad(file, result.error.issues.map((i) => i.path.join('.') || i.message).join(', '));
        continue;
      }
      parsed = result.data;
    } catch (error) {
      onBad(file, error instanceof Error ? error.message : String(error));
      continue;
    }
    for (const words of [parsed.utterance, ...(parsed.aliases ?? [])])
      byWords.set(normalize(words), parsed);
  }
  return byWords;
}

/** The `<context>` and `<request>` of the user turn, as the engine framed them. */
export function readFrame(params: Anthropic.MessageCreateParamsNonStreaming): {
  context: unknown;
  request: string;
} {
  const first = params.messages[0];
  const text =
    typeof first?.content === 'string'
      ? first.content
      : (first?.content ?? [])
          .map((b) => (b.type === 'text' ? b.text : ''))
          .join('')
          .trim();
  const unescape = (s: string) => s.replace(/&lt;/g, '<');
  const context = /<context>([\s\S]*)<\/context>/.exec(text)?.[1];
  const request = /<request>([\s\S]*)<\/request>/.exec(text)?.[1] ?? '';
  let parsed: unknown;
  try {
    parsed = context ? JSON.parse(unescape(context)) : {};
  } catch {
    parsed = {};
  }
  return { context: parsed, request: unescape(request) };
}

/** `$library.tracks.0.id` → that value in the context; a path to nothing stays as written. */
export function resolveRefs(value: unknown, context: unknown): unknown {
  if (typeof value === 'string' && value.startsWith('$')) {
    let at: unknown = context;
    for (const part of value.slice(1).split('.')) {
      if (at === null || typeof at !== 'object') return value;
      at = (at as Record<string, unknown>)[part];
    }
    return at === undefined ? value : at;
  }
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, context));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, resolveRefs(v, context)] as const),
    );
  return value;
}

export function recordedClient(fixtures: Map<string, Fixture>): ModelClient {
  let turn = 0;
  return {
    messages: {
      async create(params) {
        const { context, request } = readFrame(params);
        const fixture = fixtures.get(normalize(request));
        if (!fixture) throw new NotRecordedError();
        if (fixture.error) throw new RecordedFailure(fixture.error);
        const response = fixture.response ?? {
          stop_reason: 'end_turn' as const,
          content: [],
          usage: { input_tokens: 2000, output_tokens: 120 },
        };
        turn += 1;
        const content = response.content.map((block, index) =>
          block.type === 'text'
            ? { type: 'text', text: block.text, citations: null }
            : {
                type: 'tool_use',
                id: `toolu_recorded_${turn}_${index}`,
                name: block.name,
                input: resolveRefs(block.input, context),
              },
        );
        return {
          id: `msg_recorded_${turn}`,
          type: 'message',
          role: 'assistant',
          model: RECORDED_MODEL,
          content,
          stop_reason: response.stop_reason,
          stop_sequence: null,
          usage: {
            input_tokens: response.usage.input_tokens,
            output_tokens: response.usage.output_tokens,
            cache_read_input_tokens: response.usage.cache_read_input_tokens ?? 0,
            cache_creation_input_tokens: response.usage.cache_creation_input_tokens ?? 0,
          },
        } as unknown as Anthropic.Message;
      },
    },
  };
}
