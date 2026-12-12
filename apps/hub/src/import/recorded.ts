/**
 * Recorded import readings (`RENAISSANCE_IMPORT_RECORDED=<dir>`): a model client that replays what
 * the model read from a picture or a messy text, keyed by the SHA-256 of the picture's bytes or of
 * the text as sent, so tests, e2e and a judge run the whole import (schema, no-invention check,
 * budget, matching, review) with no key. The extractor cannot tell it from the live client.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';

import type { ModelClient } from '../ask/engine.js';

/** The model id a recorded reading reports. */
export const RECORDED_IMPORT_MODEL = 'recorded';

export const ImportFixture = z.object({
  /** What was read: a picture (its file beside the JSON) or a pasted text. */
  kind: z.enum(['image', 'text']),
  /** SHA-256 (hex) of the picture's bytes or of the text exactly as sent. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** The picture's file name in the same folder, so the key can be checked. */
  file: z.string().optional(),
  /** The text, for a text fixture, so the key can be checked. */
  text: z.string().optional(),
  note: z.string().optional(),
  /** Replays a failed call instead of a reading. */
  error: z.string().optional(),
  /** What the model returned: any JSON, replayed as the answer's text (an invalid one shows the check). */
  reading: z.unknown().optional(),
  stop_reason: z.enum(['end_turn', 'refusal', 'max_tokens']).default('end_turn'),
  usage: z
    .object({
      input_tokens: z.number().int().nonnegative(),
      output_tokens: z.number().int().nonnegative(),
    })
    .default({ input_tokens: 1800, output_tokens: 400 }),
});
export type ImportFixture = z.infer<typeof ImportFixture>;

/** The key a recorded reading is filed under: SHA-256 of the picture's bytes or the text as sent. */
export function contentKey(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

export class NotRecordedImport extends Error {
  constructor() {
    super('no recorded reading for this picture or text');
    this.name = 'NotRecordedImport';
  }
}

export function loadImportFixtures(
  dir: string,
  onBad: (file: string, why: string) => void = () => undefined,
): Map<string, ImportFixture> {
  const byKey = new Map<string, ImportFixture>();
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()) {
    try {
      const parsed = ImportFixture.safeParse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
      if (!parsed.success) {
        onBad(file, parsed.error.issues.map((i) => i.path.join('.') || i.message).join(', '));
        continue;
      }
      byKey.set(parsed.data.sha256, parsed.data);
    } catch (error) {
      onBad(file, error instanceof Error ? error.message : String(error));
    }
  }
  return byKey;
}

/** The text between `<list>` tags, unescaped, as the extractor framed it. */
function sentText(text: string): string | undefined {
  const m = /<list>\n([\s\S]*)\n<\/list>/.exec(text);
  return m?.[1]?.replace(/&lt;/g, '<').replace(/&amp;/g, '&');
}

/** The key of what a request sends: the picture's bytes, else the pasted text. */
export function requestKey(params: Anthropic.MessageCreateParamsNonStreaming): string | undefined {
  const content = params.messages[0]?.content;
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (block.type === 'image' && block.source.type === 'base64')
      return contentKey(Buffer.from(block.source.data, 'base64'));
  }
  for (const block of content) {
    if (block.type === 'text') {
      const text = sentText(block.text);
      if (text !== undefined) return contentKey(text);
    }
  }
  return undefined;
}

export function recordedImportClient(fixtures: Map<string, ImportFixture>): ModelClient {
  let turn = 0;
  return {
    messages: {
      async create(params) {
        const key = requestKey(params);
        const fixture = key ? fixtures.get(key) : undefined;
        if (!fixture) throw new NotRecordedImport();
        if (fixture.error) throw new Error(fixture.error);
        turn += 1;
        return {
          id: `msg_import_recorded_${turn}`,
          type: 'message',
          role: 'assistant',
          model: RECORDED_IMPORT_MODEL,
          content: [
            {
              type: 'text',
              text:
                typeof fixture.reading === 'string'
                  ? fixture.reading
                  : JSON.stringify(fixture.reading ?? null),
              citations: null,
            },
          ],
          stop_reason: fixture.stop_reason,
          stop_sequence: null,
          usage: {
            input_tokens: fixture.usage.input_tokens,
            output_tokens: fixture.usage.output_tokens,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        } as unknown as Anthropic.Message;
      },
    },
  };
}
