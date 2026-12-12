/**
 * "About" (F81): the hub client for `/about`, made from the signed-in session. Loaded with the
 * About panel's chunk only, never with the shell.
 */
import { createAboutClient } from '@renaissance/core/about';
import type { AboutClient } from '@renaissance/core/about';

import { hubStore } from './hub';
import { sessionStore } from './session';

/** Where the client comes from; tests swap `make`. Null while signed out or with no hub. */
export const aboutClientSource = {
  make(): AboutClient | null {
    const { client } = hubStore.get();
    const { session } = sessionStore.get();
    return client && session ? createAboutClient({ url: client.url, token: session.token }) : null;
  },
};
