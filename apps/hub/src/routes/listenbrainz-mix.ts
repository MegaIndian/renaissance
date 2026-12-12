/**
 * `GET /profiles/:profile/listenbrainz-mix` (F49): the "From ListenBrainz" mix of the signed-in
 * profile, matched to what that profile can see on the server. Another profile's mix is never
 * answered, whoever asks: 403 for a profile in the house, 404 for one the hub does not know.
 */
import type { FastifyInstance } from 'fastify';

import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';
import type { ProfileStore } from '../db/profiles.js';
import { HttpError } from '../http.js';
import { ListenBrainzReadError } from '../listenbrainz/reader.js';
import type { ListenBrainzMixService } from '../listenbrainz/mix.js';

export async function listenBrainzMixRoutes(
  app: FastifyInstance,
  deps: {
    authenticator: Authenticator;
    profiles: Pick<ProfileStore, 'get'>;
    mix: ListenBrainzMixService;
  },
): Promise<void> {
  const guard = requireProfile(deps.authenticator);

  app.get<{ Params: { profile: string } }>(
    '/profiles/:profile/listenbrainz-mix',
    { preHandler: guard },
    async (request, reply) => {
      const me = request.profile!;
      if (request.params.profile !== me.id) {
        // Admins too: a mix is made from one person's listening, and theirs alone.
        return deps.profiles.get(request.params.profile)
          ? reply.code(403).send({ error: 'forbidden' })
          : reply.code(404).send({ error: 'not_found' });
      }
      try {
        return await deps.mix.mix(me.id, request.callerToken!);
      } catch (error) {
        if (error instanceof ListenBrainzReadError)
          return reply.code(error.code === 'rate_limited' ? 503 : 502).send({
            error: 'listenbrainz_unreachable',
            message: 'ListenBrainz did not answer; try again shortly.',
          });
        // Jellyfin, read for the match: its failure is the server's, not ListenBrainz's.
        if (error instanceof HttpError)
          return reply.code(502).send({
            error: 'library_unreachable',
            message: 'The music server did not answer.',
          });
        throw error;
      }
    },
  );
}
