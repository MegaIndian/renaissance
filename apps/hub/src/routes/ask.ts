/**
 * POST /ask: the Ask bar's answer (F75, F76, ADR 0010). JSON by default; with `?stream=1` (or
 * `Accept: text/event-stream`) the answer takes shape as events: `progress` (each step), `instant`
 * (the library hits), `catalogue` (the rows to add from), `action` (each action once it ran), then
 * the whole `answer`. A `requestId` makes the ask idempotent (`askRuns`).
 *
 * Its own rate limit per person, checked after the token is known to be a profile, on top of the
 * hub's per-address one (which still applies here): one person cannot spend the household's
 * budget in a minute, and made-up tokens never get a bucket of their own.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { AskRequest } from '@renaissance/core/ask';
import type { AskResponse } from '@renaissance/core/ask';

import type { AskEvent, AskInput, Engine } from '../ask/engine.js';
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

/** One ask in flight or just answered: its events so far, who is listening, and the answer. */
interface Run {
  text: string;
  at: number;
  events: AskEvent[];
  listeners: Set<(event: AskEvent) => void>;
  answer: Promise<AskResponse>;
}

/** How long an answered ask is kept for a repeat of its id, and how many are kept at most. */
export const RUN_TTL_MS = 5 * 60_000;
export const MAX_RUNS = 500;

/**
 * Asks by `(profile, requestId)`: the same id twice is the same ask (React StrictMode's second
 * effect, a retry after a dropped connection), so its actions run once (judge D). A repeat joins
 * the first: the events so far, then the rest, then the same answer. The id is the caller's own,
 * per profile, so one person's id never reaches another's answer.
 */
export function askRuns(engine: Engine, now: () => number = Date.now) {
  const runs = new Map<string, Run>();
  function prune(at: number): void {
    for (const [key, run] of runs) if (at - run.at >= RUN_TTL_MS) runs.delete(key);
    // Oldest first (a Map keeps insertion order).
    while (runs.size >= MAX_RUNS) runs.delete(runs.keys().next().value!);
    // A run evicted while it still runs answers its own callers; a repeat of its id after that
    // starts anew, which takes MAX_RUNS other asks inside RUN_TTL_MS (the per-person limit's 20 a
    // minute makes that a household of 5 asking non-stop for 5 minutes).
  }
  return {
    /** Starts the ask, or joins the one with the same id; `reused` when the id named other words. */
    start(
      input: AskInput,
      requestId: string | undefined,
      listen: (event: AskEvent) => void,
    ): { run: Run; stop: () => void } | 'reused' {
      const at = now();
      const key = requestId ? `${input.profile.id}\u0000${requestId}` : undefined;
      const known = key ? runs.get(key) : undefined;
      if (known && at - known.at < RUN_TTL_MS) {
        if (known.text !== input.text) return 'reused';
        for (const event of known.events) listen(event);
        known.listeners.add(listen);
        return { run: known, stop: () => known.listeners.delete(listen) };
      }
      const listeners = new Set([listen]);
      const events: AskEvent[] = [];
      const answer = engine.ask({
        ...input,
        emit: (event) => {
          events.push(event);
          for (const l of listeners) l(event);
        },
      });
      const run: Run = { text: input.text, at, events, listeners, answer };
      if (key) {
        prune(at);
        runs.set(key, run);
        // A failed ask may be tried again with the same id: nothing of it is kept.
        answer.catch(() => {
          if (runs.get(key) === run) runs.delete(key);
        });
      }
      return { run, stop: () => listeners.delete(listen) };
    },
  };
}

export async function askRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; engine: Engine; perMinute: number },
): Promise<void> {
  const runs = askRuns(deps.engine);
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
      if (!wantsStream) {
        const started = runs.start(input, parsed.data.requestId, () => undefined);
        if (started === 'reused') return reply.code(409).send({ error: 'request_id_reused' });
        started.stop();
        return started.run.answer;
      }

      // Checked before the stream opens, so a reused id is a plain 409.
      const buffered: AskEvent[] = [];
      let open = false;
      const send = (event: string, data: unknown) => {
        if (!reply.raw.destroyed)
          reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const started = runs.start(input, parsed.data.requestId, (e) => {
        if (open) send(e.event, e.data);
        else buffered.push(e);
      });
      if (started === 'reused') return reply.code(409).send({ error: 'request_id_reused' });

      const origin = reply.getHeader('access-control-allow-origin');
      reply.hijack();
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        ...(origin ? { 'access-control-allow-origin': String(origin), vary: 'Origin' } : {}),
      });
      open = true;
      for (const e of buffered.splice(0)) send(e.event, e.data);
      // A client that goes away stops listening; the ask itself finishes (its actions stand).
      reply.raw.on('close', started.stop);
      try {
        send('answer', await started.run.answer);
      } catch (error) {
        request.log.error(
          { kind: 'ask', error: error instanceof Error ? error.message : String(error) },
          'ask failed',
        );
        send('error', { error: 'ask_failed' });
      }
      started.stop();
      reply.raw.end();
    },
  );
}
