/**
 * POST /ask: the Ask bar's answer (F75, F76, ADR 0010). JSON by default; with `?stream=1` (or
 * `Accept: text/event-stream`) the hub's library hits go first as an `instant` event and the full
 * answer follows as `answer`, so the apps show the cards as soon as the model is done.
 *
 * Its own rate limit per person, checked after the token is known to be a profile, on top of the
 * hub's per-address one (which still applies here): one person cannot spend the household's
 * budget in a minute, and made-up tokens never get a bucket of their own.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { AskRequest } from '@renaissance/core/ask';

import type { AskInput, Engine } from '../ask/engine.js';
import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';

export { askTools } from '@renaissance/core/ask';

/** Asks per profile per minute, a fixed window; 0 turns it off. */
export function perProfileLimit(perMinute: number, now: () => number = Date.now) {
  const windows = new Map<string, { start: number; count: number }>();
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (perMinute <= 0 || !request.profile) return;
    const at = now();
    for (const [id, w] of windows) if (at - w.start >= 60_000) windows.delete(id);
    const id = request.profile.id;
    const w = windows.get(id) ?? { start: at, count: 0 };
    w.count += 1;
    windows.set(id, w);
    if (w.count > perMinute) {
      const wait = Math.max(1, Math.ceil((w.start + 60_000 - at) / 1000));
      return reply
        .code(429)
        .header('retry-after', String(wait))
        .send({ error: 'rate_limited', message: 'Too many asks this minute.' });
    }
  };
}

export async function askRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; engine: Engine; perMinute: number },
): Promise<void> {
  app.post(
    '/ask',
    {
      preHandler: [requireProfile(deps.authenticator), perProfileLimit(deps.perMinute)],
      bodyLimit: 16 * 1024,
    },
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
