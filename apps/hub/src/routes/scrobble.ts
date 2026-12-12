/**
 * /scrobble (F60), every route for the signed-in profile only, on its own connections and queue:
 * `GET /scrobble` the status, `POST /scrobble/settings` the on/off switch, `POST
 * /scrobble/lastfm/connect` and `/scrobble/lastfm/session` Last.fm's web auth, `POST
 * /scrobble/listenbrainz` the user token, `DELETE /scrobble/:service` disconnect, `POST
 * /scrobble/now-playing` and `/scrobble/listen` from the player. No answer ever carries a token,
 * a session key or the API secret.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';

import {
  LastfmConnectInput,
  LastfmSessionInput,
  ListenBrainzConnectInput,
  ListenInput,
  NowPlayingInput,
  ScrobbleService,
  ScrobbleSettingsInput,
} from '@renaissance/core/scrobble';

import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';
import { ScrobbleUserError } from '../scrobble/service.js';
import type { ScrobbleHubService } from '../scrobble/service.js';

export async function scrobbleRoutes(
  app: FastifyInstance,
  deps: {
    authenticator: Authenticator;
    scrobble: ScrobbleHubService;
    /** Browser origins allowed to call the hub; a Last.fm callback must go back to one of them. */
    corsOrigins: readonly string[];
  },
): Promise<void> {
  const guard = requireProfile(deps.authenticator);
  const invalid = (reply: FastifyReply, issues: unknown) =>
    reply.code(400).send({ error: 'invalid_request', issues });
  const userError = (reply: FastifyReply, error: unknown) => {
    if (error instanceof ScrobbleUserError)
      return reply.code(error.status).send({ error: error.code, message: error.message });
    throw error;
  };

  app.get('/scrobble', { preHandler: guard }, async (request) =>
    deps.scrobble.status(request.profile!.id),
  );

  app.post('/scrobble/settings', { preHandler: guard }, async (request, reply) => {
    const parsed = ScrobbleSettingsInput.safeParse(request.body);
    if (!parsed.success) return invalid(reply, parsed.error.issues);
    return deps.scrobble.setEnabled(request.profile!.id, parsed.data.enabled);
  });

  app.post('/scrobble/lastfm/connect', { preHandler: guard }, async (request, reply) => {
    const parsed = LastfmConnectInput.safeParse(request.body);
    if (!parsed.success) return invalid(reply, parsed.error.issues);
    // Last.fm hands the token to whatever page the callback names: only the app's own pages.
    const origin = new URL(parsed.data.callback).origin;
    const caller = request.headers.origin;
    if (!deps.corsOrigins.includes(origin) && origin !== caller)
      return reply.code(400).send({
        error: 'callback_not_allowed',
        message: 'The Last.fm callback must be a page of this app.',
      });
    try {
      return { url: deps.scrobble.lastfmConnectUrl(request.profile!.id, parsed.data.callback) };
    } catch (error) {
      return userError(reply, error);
    }
  });

  app.post('/scrobble/lastfm/session', { preHandler: guard }, async (request, reply) => {
    const parsed = LastfmSessionInput.safeParse(request.body);
    if (!parsed.success) return invalid(reply, parsed.error.issues);
    try {
      return await deps.scrobble.lastfmSession(
        request.profile!.id,
        parsed.data.token,
        parsed.data.state,
      );
    } catch (error) {
      return userError(reply, error);
    }
  });

  app.post('/scrobble/listenbrainz', { preHandler: guard }, async (request, reply) => {
    const parsed = ListenBrainzConnectInput.safeParse(request.body);
    if (!parsed.success) return invalid(reply, parsed.error.issues);
    try {
      return await deps.scrobble.listenBrainzConnect(request.profile!.id, parsed.data.token);
    } catch (error) {
      return userError(reply, error);
    }
  });

  app.delete<{ Params: { service: string } }>(
    '/scrobble/:service',
    { preHandler: guard },
    async (request, reply) => {
      const parsed = ScrobbleService.safeParse(request.params.service);
      if (!parsed.success) return reply.code(404).send({ error: 'not_found' });
      return deps.scrobble.disconnect(request.profile!.id, parsed.data);
    },
  );

  app.post('/scrobble/now-playing', { preHandler: guard }, async (request, reply) => {
    const parsed = NowPlayingInput.safeParse(request.body);
    if (!parsed.success) return invalid(reply, parsed.error.issues);
    // Answered at once: the player never waits on Last.fm or ListenBrainz.
    void deps.scrobble.nowPlaying(request.profile!.id, parsed.data.song).catch(() => undefined);
    return reply.code(204).send();
  });

  app.post('/scrobble/listen', { preHandler: guard }, async (request, reply) => {
    const parsed = ListenInput.safeParse(request.body);
    if (!parsed.success) return invalid(reply, parsed.error.issues);
    const result = deps.scrobble.listen(request.profile!.id, parsed.data);
    return reply.code(result === 'queued' ? 202 : 200).send({ result });
  });
}
