/**
 * POST /import/extract (F79, ADR 0038): a picture, a pasted text or a public playlist link in, the
 * songs or albums it names out (core's `ExtractResponse`). The apps match the list against the
 * library themselves (#62's matcher), so nothing here touches the library or the requests.
 *
 * Signed in only, with its own per-person limit on top of the hub's per-address one; the body may
 * hold a picture, so its limit is 6 MB here and 16 kB everywhere else.
 */
import type { FastifyInstance } from 'fastify';

import { ExtractRequest } from '@renaissance/core/import-anything';

import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';
import type { ImportExtractor } from '../import/extract.js';
import { perProfileLimit } from './ask.js';

/** Base64 of the largest picture, plus room for the JSON around it. */
export const IMPORT_BODY_LIMIT = 6 * 1024 * 1024;

export async function importRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; extractor: ImportExtractor; perMinute: number },
): Promise<void> {
  app.post(
    '/import/extract',
    {
      // Before the body is read: a caller with no profile is refused without the hub parsing 6 MB.
      onRequest: [requireProfile(deps.authenticator), perProfileLimit(deps.perMinute)],
      bodyLimit: IMPORT_BODY_LIMIT,
    },
    async (request, reply) => {
      const parsed = ExtractRequest.safeParse(request.body);
      // The issues are left out: they would echo the picture's base64 back.
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
      return deps.extractor.extract(request.profile!, parsed.data);
    },
  );
}
