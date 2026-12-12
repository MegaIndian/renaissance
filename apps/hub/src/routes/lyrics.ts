/**
 * `GET /lyrics/:trackId` (F41): LrcLib's matches for a library song the server has no lyrics for,
 * best first, and whether this profile may save them to the server (admins only; Jellyfin checks
 * again when the app saves). Signed in only: the song is read from Jellyfin with the caller's token.
 */
import type { OnlineLyricsAnswer } from '@renaissance/core/lrclib';
import type { FastifyInstance } from 'fastify';

import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';
import { HttpError } from '../http.js';
import type { LyricsService } from '../lyrics/service.js';

/** Jellyfin ids: 32 hex digits, with or without dashes. */
const TRACK_ID = /^[A-Za-z0-9-]{1,64}$/;

export async function lyricsRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; lyrics: LyricsService | undefined },
): Promise<void> {
  const guard = requireProfile(deps.authenticator);
  app.get<{ Params: { trackId: string } }>(
    '/lyrics/:trackId',
    { preHandler: guard },
    async (request, reply) => {
      const { trackId } = request.params;
      if (!TRACK_ID.test(trackId)) return reply.code(400).send({ error: 'invalid_request' });
      if (!deps.lyrics) return reply.code(503).send({ error: 'lrclib_off' });
      let matches: Awaited<ReturnType<LyricsService['matches']>>;
      try {
        matches = await deps.lyrics.matches(request.callerToken ?? '', trackId);
      } catch (error) {
        // Jellyfin (reading the song) or LrcLib: the app says the lookup failed and offers a retry.
        const service = error instanceof HttpError ? error.service : 'lrclib';
        return reply.code(502).send({ error: 'upstream_error', service });
      }
      if (matches === 'not_found') return reply.code(404).send({ error: 'not_found' });
      const answer: OnlineLyricsAnswer = { matches, canSave: request.profile?.role === 'admin' };
      return answer;
    },
  );
}
