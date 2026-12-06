/**
 * `GET /preview/:id`: a 302 to a fresh 30-second Deezer preview for `dz:track:<id>`. Deezer's
 * preview links expire 15 minutes after they are issued, while Discover and search answers are
 * cached for hours, so a sample tapped later failed with no sound (2026-12-05). The player sends
 * a sample here whenever its own link is close to expiry. No sign-in: an `<audio>` element cannot
 * send a header, and the answer is Deezer's public preview.
 */
import type { FastifyInstance } from 'fastify';

import type { DeezerClient } from '../catalogue/deezer.js';
import type { Logger } from '../log.js';

/** A link is reused while it has at least this long left. */
const MARGIN_MS = 2 * 60_000;
const KEEP = 500;

/** When a Deezer preview link stops working (`hdnea=exp=<seconds>`), in ms; undefined if it does not say. */
export function previewExpiry(url: string): number | undefined {
  const match = /exp=(\d{9,})/.exec(url);
  return match ? Number(match[1]) * 1000 : undefined;
}

export async function previewRoutes(
  app: FastifyInstance,
  deps: { deezer: DeezerClient; log: Logger; now?: () => number },
): Promise<void> {
  const now = deps.now ?? Date.now;
  const fresh = new Map<number, { url: string; until: number }>();
  /** Ids Deezer had no preview for, kept 10 minutes so random ids cannot keep the limiter busy. */
  const missing = new Map<number, number>();

  app.get<{ Params: { id: string } }>('/preview/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id <= 0)
      return reply.code(400).send({ error: 'invalid_request' });
    const known = fresh.get(id);
    if (known && known.until - now() > MARGIN_MS)
      return reply.header('cache-control', 'no-store').redirect(known.url, 302);
    const missedAt = missing.get(id);
    if (missedAt !== undefined && now() - missedAt < 10 * 60_000)
      return reply.code(404).send({ error: 'no_preview' });
    let track: Awaited<ReturnType<DeezerClient['track']>>;
    try {
      track = await deps.deezer.track(id);
    } catch {
      // The limiter is full (a Discover build): ask again in a moment, nothing remembered.
      return reply.code(503).send({ error: 'busy' });
    }
    if (track === undefined) return reply.code(502).send({ error: 'deezer_unreachable' });
    if (!track?.preview) {
      // Info, not warn: anyone can ask for any id, and warnings land in the error log's table.
      deps.log.info({ kind: 'sample', deezerId: id }, 'no fresh preview from Deezer');
      if (missing.size >= KEEP) missing.delete(missing.keys().next().value as number);
      missing.set(id, now());
      return reply.code(404).send({ error: 'no_preview' });
    }
    const url = track.preview;
    if (fresh.size >= KEEP) fresh.delete(fresh.keys().next().value as number);
    fresh.set(id, { url, until: previewExpiry(url) ?? now() + 10 * 60_000 });
    return reply.header('cache-control', 'no-store').redirect(url, 302);
  });
}
