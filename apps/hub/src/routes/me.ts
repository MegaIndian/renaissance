/**
 * GET /me: the profile the hub answers this token as (F63). The apps read the role here to decide
 * whether to offer "Whole house"; the hub still checks the role on every house call.
 */
import type { FastifyInstance } from 'fastify';

import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';

export async function meRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator },
): Promise<void> {
  app.get(
    '/me',
    { preHandler: requireProfile(deps.authenticator) },
    async (request) => request.profile,
  );
}
