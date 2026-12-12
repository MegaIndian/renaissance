/**
 * Startup wiring: restore the session from the vault, then follow it. Signed in: open this user's
 * library cache, refresh it, restore the saved queue, follow the chosen language. Signed out: stop
 * the library, clear the player and the per-user queries so nothing of one person shows for the
 * next; a sign-out the user asked for also deletes that user's library database and saved queue from
 * this browser (F86). An expired token keeps them for the same person's next sign-in. The hub (F61)
 * follows the same session. A sign-out in
 * another tab is followed here, with the same reason, so no tab keeps a dead token alive.
 */
import type { QueryClient } from '@tanstack/react-query';
import type { Session } from '@renaissance/core';

import { desktopBridge } from './desktop-bridge';
import { startHub } from './hub';
import { i18n, setLanguage, withStrings } from './i18n';
import { deleteLibrary, startLibrary, stopLibrary } from './library';
import {
  cancelResume,
  forgetQueue,
  getPlayer,
  hardwareVolume,
  restoreQueue,
  setOutput,
  songLoaded,
} from './player';
import { stopPreview } from './preview';
import { followOtherTabs, restoreSession, sessionStore } from './session';
import { settingsStore } from './settings';

/**
 * The media server's address (no token, nothing secret), read by `public/preconnect.js` before any
 * script module loads so the browser opens its connection while the app downloads (speed pass,
 * 2026-12-05). Cleared on a sign-out.
 */
export const SERVER_HINT_KEY = 'renaissance.serverOrigin';

function rememberServer(url: string | null): void {
  try {
    if (url) localStorage.setItem(SERVER_HINT_KEY, new URL(url).origin);
    else localStorage.removeItem(SERVER_HINT_KEY);
  } catch {
    /* a hint only */
  }
}

export function startApp(queryClient: QueryClient): void {
  let lastUserKey: string | null = null;
  let lastSession: Session | null = null;
  sessionStore.subscribe((state) => {
    const key = state.session ? `${state.session.server.id}:${state.session.userId}` : null;
    if (key === lastUserKey) return;
    lastUserKey = key;
    if (state.status === 'signedIn' && state.session && state.adapter) {
      lastSession = state.session;
      rememberServer(state.session.server.url);
      void startLibrary(state.adapter, state.session);
      restoreQueue(state.session.userId);
    } else if (state.status === 'signedOut') {
      stopLibrary();
      cancelResume();
      getPlayer().clear();
      queryClient.clear();
      // Discover's answers in this tab were built from this person's library.
      void import('./discover').then((m) => m.resetDiscover());
      if (lastSession && state.reason !== 'expired') {
        rememberServer(null);
        void deleteLibrary(lastSession);
        forgetQueue(lastSession.userId);
      }
      lastSession = null;
    }
  });
  // A sign-out in another tab of this browser ends the session here too (shared vault, revoked token).
  followOtherTabs();
  // The hub follows the session: its client is built from the signed-in Jellyfin token (F61).
  startHub(i18n.t.bind(i18n));
  // The session mood follows the player and reloads per user; its own chunk, off the first paint.
  void import('./mood').then((m) => m.startMood());
  // The desktop app (ADR 0024): tray and media keys drive the player; a browser never loads this.
  const desktop = desktopBridge();
  if (desktop) {
    void withStrings(() => import('./desktop'), ['desktop'])().then((m) =>
      m.startDesktop(desktop, { player: getPlayer(), i18n }),
    );
    // Bit-perfect output (ADR 0035): the shell's engine plays under the player when it is on.
    const audio = desktop.audio;
    if (audio) {
      void withStrings(() => import('./desktop-output'), ['desktop'])().then((m) =>
        m.startOutput(audio, {
          setOutput,
          hardwareVolume,
          loaded: songLoaded,
          stopPreview,
          session: () => sessionStore.get().session,
          onSession: (listener) => sessionStore.subscribe(listener),
        }),
      );
    }
  }
  const language = settingsStore.get().language;
  if (language) void setLanguage(language);
  void restoreSession();
}
