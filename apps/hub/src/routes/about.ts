/**
 * "About" (F81, ADR 0021): `GET /about/:kind/:id?language=` answers the facts, the Wikipedia
 * excerpt and the cited summary for an album or an artist; `POST /about/:kind/:id/report/:hash`
 * is "Report a mistake" on the summary with that hash. A library id is read with the caller's
 * own Jellyfin token, so nobody learns about an item they cannot see. Its own per-person limit,
 * at the Ask bar's rate (`RENAISSANCE_ASK_RATE_LIMIT`), on top of the per-address one.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { ABOUT_ID, AboutKind } from '@renaissance/core/about';

import { AboutNotFound, AboutUnavailable } from '../about/service.js';
import type { AboutService } from '../about/service.js';
import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';
import { perProfileLimit } from './ask.js';

const Params = z.object({
  kind: AboutKind,
  id: z.string().regex(ABOUT_ID),
  hash: z
    .string()
    .regex(/^[0-9a-f]{16}$/)
    .optional(),
});
const Query = z.object({ language: z.enum(['en', 'gu']).optional() });

export async function aboutRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; about: AboutService; perMinute: number },
): Promise<void> {
  const preHandler = [requireProfile(deps.authenticator), perProfileLimit(deps.perMinute)];
  const handle = (report: boolean) =>
    async function (request: FastifyRequest, reply: FastifyReply) {
      const params = Params.safeParse(request.params);
      const query = Query.safeParse(request.query);
      if (!params.success || !query.success || (report && !params.data.hash))
        return reply.code(400).send({ error: 'invalid_request' });
      const profile = request.profile!;
      const input = {
        profile,
        token: request.callerToken!,
        kind: params.data.kind,
        id: params.data.id,
        language: query.data.language ?? profile.language,
      };
      try {
        return report
          ? await deps.about.report({ ...input, hash: params.data.hash! })
          : await deps.about.get(input);
      } catch (error) {
        if (error instanceof AboutNotFound) return reply.code(404).send({ error: 'not_found' });
        if (error instanceof AboutUnavailable)
          return error.service === 'jellyfin'
            ? reply.code(503).send({ error: 'jellyfin_unreachable' })
            : reply.code(503).send({ error: 'busy', message: 'MusicBrainz did not answer.' });
        throw error;
      }
    };
  app.get('/about/:kind/:id', { preHandler }, handle(false));
  app.post('/about/:kind/:id/report/:hash', { preHandler }, handle(true));
}
