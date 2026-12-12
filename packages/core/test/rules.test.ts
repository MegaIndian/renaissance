import { describe, expect, it } from 'vitest';

import { HubError } from '../src/hub-client';
import { Rule, RuleInput, createRulesClient } from '../src/rules';

describe('rules client (F80)', () => {
  it('calls /rules with the token and validates the answers', async () => {
    const calls: { url: string; method: string; body?: string; auth: string | undefined }[] = [];
    const rule = {
      id: 3,
      profile: 'u1',
      text: 'no live versions',
      createdAt: '2026-12-12T10:00:00.000Z',
      applies: ['fetch', 'mixes', 'assistant'],
    };
    const client = createRulesClient({
      url: 'http://hub.test/',
      token: 'tok',
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({
          url,
          method: init.method ?? 'GET',
          ...(init.body ? { body: init.body as string } : {}),
          auth: (init.headers as Record<string, string>).authorization,
        });
        if (url.endsWith('/rules/house'))
          return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
        return new Response(
          JSON.stringify(url.endsWith('/rules') && init.method === 'GET' ? [rule] : rule),
        );
      }) as typeof fetch,
    });
    expect(await client.list()).toEqual([rule]);
    expect(await client.add('no live versions')).toEqual(rule);
    expect(await client.edit(3, 'no remixes')).toEqual(rule);
    expect(await client.remove(3)).toEqual(rule);
    await expect(client.house()).rejects.toEqual(new HubError(403, 'forbidden'));
    expect(calls.map((c) => `${c.method} ${c.url} ${c.body ?? ''}`.trim())).toEqual([
      'GET http://hub.test/rules',
      'POST http://hub.test/rules {"text":"no live versions"}',
      'PATCH http://hub.test/rules/3 {"text":"no remixes"}',
      'DELETE http://hub.test/rules/3',
      'GET http://hub.test/rules/house',
    ]);
    expect(calls.every((c) => c.auth === 'Bearer tok')).toBe(true);
  });

  it('keeps a rule to 1 to 200 characters, trimmed, and reads one from an older hub', () => {
    expect(RuleInput.parse({ text: '  no live ' })).toEqual({ text: 'no live' });
    expect(RuleInput.safeParse({ text: ' ' }).success).toBe(false);
    expect(RuleInput.safeParse({ text: 'x'.repeat(201) }).success).toBe(false);
    expect(
      Rule.parse({ id: 1, profile: 'u1', text: 'x', createdAt: '2026-12-12T10:00:00.000Z' }),
    ).not.toHaveProperty('applies');
  });

  it('a body that is not JSON keeps the generic code', async () => {
    const client = createRulesClient({
      url: 'http://hub.test',
      fetch: (async () => new Response('down', { status: 502 })) as unknown as typeof fetch,
    });
    await expect(client.list()).rejects.toMatchObject({ status: 502, code: 'http_error' });
  });
});
