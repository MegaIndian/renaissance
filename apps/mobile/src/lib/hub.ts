/**
 * The hub for the phone's Ask bar (F75, ADR 0007 point 4): `EXPO_PUBLIC_HUB_URL` when the build
 * names one, else the signed-in server's host on the hub's default port, as on web. The app sends
 * the Jellyfin token it already holds; the hub turns it into a profile.
 */
import { createAskClient } from '@renaissance/core/ask';
import type { AskClient } from '@renaissance/core/ask';
import type { Session } from '@renaissance/core';

import { sessionStore } from './session';

export const HUB_PORT = 8787;

export function hubUrlFor(
  session: Pick<Session, 'server'>,
  fromEnv: string | undefined = process.env.EXPO_PUBLIC_HUB_URL,
): string | null {
  if (fromEnv) return fromEnv;
  try {
    const server = new URL(session.server.url);
    return `${server.protocol}//${server.hostname}:${HUB_PORT}`;
  } catch {
    return null;
  }
}

/** Where the client comes from; tests swap `make`. Null while signed out. */
export const askClientSource = {
  make(): AskClient | null {
    const { session } = sessionStore.get();
    const url = session ? hubUrlFor(session) : null;
    return session && url ? createAskClient({ url, token: session.token }) : null;
  },
};
