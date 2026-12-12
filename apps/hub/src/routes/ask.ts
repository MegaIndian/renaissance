/**
 * POST /ask: the Ask bar's answer (F75, F76, ADR 0010). JSON by default; with `?stream=1` (or
 * `Accept: text/event-stream`) the hub's library hits go first as an `instant` event and the full
 * answer follows as `answer`, so the apps show the cards as soon as the model is done.
 *
 * Its own rate limit, per caller (the token's hash, never the token), on top of the hub's per
 * address one: one person typing fast cannot spend the household's budget in a minute.
 */
import { createHash } from 'node:crypto';

import type { FastifyInstance, FastifyRequest } from 'fastify';

import { AskRequest } from '@renaissance/core/ask';

import type { AskInput, Engine } from '../ask/engine.js';
import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile, tokenFrom } from '../auth/plugin.js';

export { askTools } from '@renaissance/core/ask';

/** The rate-limit key: a hash of the caller's token, else the address. */
export function askCaller(request: FastifyRequest): string {
  const token = tokenFrom(request);
  return token
    ? `ask:${createHash('sha256').update(token).digest('hex').slice(0, 32)}`
    : `ask:${request.ip}`;
}

export async function askRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; engine: Engine; perMinute: number },
): Promise<void> {
  const limit =
    deps.perMinute > 0
      ? { rateLimit: { max: deps.perMinute, timeWindow: '1 minute', keyGenerator: askCaller } }
      : {};
  app.post(
    '/ask',
    { preHandler: requireProfile(deps.authenticator), bodyLimit: 16 * 1024, config: limit },
    async (request, reply) => {
      const parsed = AskRequest.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
      const input: AskInput = {
        profile: request.profile!,
        token: request.callerToken!,
        text: parsed.data.text,
      };
      if (parsed.data.language) input.language = parsed.data.language;
      const wantsStream =
        (request.query as { stream?: string }).stream === '1' ||
        (request.headers.accept ?? '').includes('text/event-stream');
      if (!wantsStream) return deps.engine.ask(input);

      const origin = reply.getHeader('access-control-allow-origin');
      reply.hijack();
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        ...(origin ? { 'access-control-allow-origin': String(origin), vary: 'Origin' } : {}),
      });
      const send = (event: string, data: unknown) =>
        reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      try {
        const answer = await deps.engine.ask({
          ...input,
          onInstant: (instant) => send('instant', instant),
        });
        send('answer', answer);
      } catch (error) {
        request.log.error(
          { kind: 'ask', error: error instanceof Error ? error.message : String(error) },
          'ask failed',
        );
        send('error', { error: 'ask_failed' });
      }
      reply.raw.end();
    },
  );
}
