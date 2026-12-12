import { detectServerKind } from '@renaissance/core';
import type { Server } from '@renaissance/core';
import { useCallback, useState } from 'react';

export {
  addressHasScheme,
  classifySignInError,
  createAdapter,
  loadAdapter,
  isPlainHttp,
  serverFromAddress,
  signIn,
  signInWithQuickConnect,
  withHttp,
} from './session';

const LAST_SERVER_KEY = 'renaissance.lastServer';

/** The last server address typed, so the family only types it once per browser. */
export function useLastServer(): [string, (url: string) => void] {
  const [value, setValue] = useState(() => {
    try {
      return localStorage.getItem(LAST_SERVER_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const remember = useCallback((url: string) => {
    setValue(url);
    try {
      localStorage.setItem(LAST_SERVER_KEY, url);
    } catch {
      /* private window */
    }
  }, []);
  return [value, remember];
}

/**
 * Which kind of server answers at this address (F6): the same server with its `kind` set. Throws
 * when nothing that looks like Jellyfin or Subsonic answers there. Here, not in the session module,
 * so the probe loads with the sign-in screen and stays out of the app shell.
 */
export async function identifyServer(server: Server): Promise<Server> {
  return { ...server, kind: await detectServerKind(server.url) };
}
