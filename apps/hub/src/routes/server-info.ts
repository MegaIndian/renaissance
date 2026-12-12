import type { FastifyInstance } from 'fastify';

import type { HubConfig } from '../config.js';

/**
 * The Jellyfin address this hub was set up with, for the sign-in screen's "Find my server" (F4,
 * ADR 0016). No token: the person asking is not signed in yet, and the address is not a secret (it
 * is what every device in the house types). Only the scheme, host, port and path leave the hub;
 * user details, a query or a fragment in the configured value never do.
 */
export async function serverInfoRoutes(app: FastifyInstance, config: HubConfig): Promise<void> {
  const url = publicJellyfinUrl(config);
  app.get('/server-info', async () => ({ service: 'renaissance-hub', jellyfin: { url } }));
}

/**
 * `RENAISSANCE_JELLYFIN_PUBLIC_URL`, else `JELLYFIN_URL` (also when the public one is not an http(s)
 * address), reduced to scheme, host, port and path.
 */
export function publicJellyfinUrl(config: HubConfig): string | null {
  return httpAddress(config.jellyfin.publicUrl) ?? httpAddress(config.jellyfin.url);
}

function httpAddress(configured: string | undefined): string | null {
  if (!configured) return null;
  try {
    const url = new URL(configured);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const path = url.pathname.replace(/\/+$/, '');
    return `${url.origin}${path}`;
  } catch {
    return null;
  }
}
