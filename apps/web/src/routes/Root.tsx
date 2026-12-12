import { Suspense, lazy, useEffect, useRef } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';

import { AskBar } from '../components/AskBar';
import { Icon } from '../components/Icon';
import { LanguageSwitch } from '../components/LanguageSwitch';
import { NowPlayingBar } from '../components/NowPlayingBar';
import { ScrollContainerContext } from '../components/ScrollContainer';
import { Sidebar } from '../components/Sidebar';
import { TabBar } from '../components/TabBar';
import { Toast } from '../components/Toast';
import type { OfflineBanner as OfflineBannerType } from '../components/OfflineBanner';
import { focusRing } from '../components/focus';
import { withStrings } from '../lib/i18n';
import { useIsDesktop } from '../lib/media';
import { useMode } from '../lib/mode';
import {
  checkServer,
  isOffline,
  offlineHint,
  offlineStore,
  setOfflineMode,
  useOfflineState,
} from '../lib/offline';
import { useSession } from '../lib/queries';
import { routeTitleKey, setTitle } from '../lib/title';

/**
 * Dialogs render nothing until one opens; their code, the playlist actions and their strings
 * (`playlist`, `tracks`) load beside the shell, off the first paint.
 */
const Dialogs = lazy(() =>
  withStrings(() => import('../components/Dialogs'), ['playlist', 'tracks'])().then((m) => ({
    default: m.Dialogs,
  })),
);

/**
 * While offline (Q19), a line under the top bar says so; its code and strings (`downloads`) load only
 * then. When they cannot load (offline, not kept on the device) there is no line this time, and the
 * next offline spell tries again: the failed loader is replaced once the app is back online.
 */
let bannerFailed = false;
function loadOfflineBanner() {
  return lazy(() =>
    withStrings(() => import('../components/OfflineBanner'), ['downloads'])().then(
      (m) => ({ default: m.OfflineBanner }),
      () => {
        bannerFailed = true;
        return { default: NoBanner };
      },
    ),
  );
}
offlineStore.subscribe((state) => {
  if (bannerFailed && !isOffline(state)) {
    bannerFailed = false;
    OfflineBanner = loadOfflineBanner();
  }
});
function NoBanner(_: ComponentProps<typeof OfflineBannerType>): ReactNode {
  return null;
}
let OfflineBanner = loadOfflineBanner();

/**
 * The shell. Desktop (768 px and up): Sidebar, the Ask bar as a top bar, content, player.
 * Phone: header with the avatar (Settings when signed in, Sign in when not) and, signed out or in
 * advanced mode, the language switch (simple mode keeps Language in Settings and on the sign-in
 * screen), content, the Ask bar above the player, TabBar. The Ask bar is rendered once, here, so it
 * is on every screen (DESIGN.md rule 7). The router's error element passes its own content as
 * `children`. When the server revokes the token the shell routes to sign-in, which says why.
 */
export function Root({ children }: { children?: ReactNode }) {
  const { t, i18n } = useTranslation();
  const desktop = useIsDesktop();
  const session = useSession();
  const mode = useMode();
  const navigate = useNavigate();
  const location = useLocation();
  const main = useRef<HTMLElement>(null);
  const lastPath = useRef(location.pathname);
  const signedIn = session.status === 'signedIn';
  const offlineState = useOfflineState();
  const offline = isOffline(offlineState);
  const expired = session.status === 'signedOut' && session.reason === 'expired';
  useEffect(() => {
    if (expired && location.pathname !== '/sign-in') void navigate('/sign-in');
  }, [expired, location.pathname, navigate]);
  // The tab and the history read the screen's name, in the chosen language (design AH); the album,
  // artist, playlist and not-found screens set their own once they know it.
  useEffect(() => {
    const key = routeTitleKey(location.pathname);
    if (key) setTitle(t(key));
  }, [location.pathname, t, i18n.language]);
  // A navigation moves focus into the new screen, so the next Tab is its first control and a
  // screen reader announces the change; the first paint leaves focus where the browser put it.
  useEffect(() => {
    if (lastPath.current === location.pathname) return;
    lastPath.current = location.pathname;
    main.current?.focus({ preventScroll: true });
  }, [location.pathname]);
  return (
    <div className="flex h-full flex-row">
      {desktop ? <Sidebar /> : null}
      <div className="flex min-w-0 flex-1 flex-col">
        {desktop ? (
          <div className="relative z-10 border-b border-border px-6 py-3">
            <AskBar />
          </div>
        ) : (
          <header className="brand-header flex items-center gap-3 border-b border-border bg-card px-4 py-2">
            <span aria-hidden className="inline-block size-3.5 rounded-sm bg-primary" />
            <span className="brand-name min-w-0 flex-1 truncate text-body font-semibold">
              {t('app.name')}
            </span>
            {!signedIn || mode === 'advanced' ? <LanguageSwitch /> : null}
            <NavLink
              to={signedIn ? '/settings' : '/sign-in'}
              aria-label={signedIn ? t('nav.settings') : t('signIn.submit')}
              className={({ isActive }) =>
                `grid size-8 place-items-center rounded-pill border border-border ${focusRing} ${
                  isActive ? 'bg-muted text-foreground' : 'text-muted-foreground'
                }`
              }
            >
              <Icon name={signedIn ? 'settings' : 'person'} />
            </NavLink>
          </header>
        )}
        {offline && signedIn ? (
          <Suspense fallback={null}>
            <OfflineBanner
              manual={offlineState.manual}
              onOnline={() => setOfflineMode(false)}
              onRetry={checkServer}
              onHint={offlineHint.set}
            />
          </Suspense>
        ) : null}
        <ScrollContainerContext.Provider value={main}>
          <main
            ref={main}
            tabIndex={-1}
            className="min-w-0 flex-1 overflow-x-hidden overflow-y-auto p-4 outline-none md:p-6"
          >
            <Suspense fallback={<p className="sr-only">{t('player.loading')}</p>}>
              {children ?? <Outlet />}
            </Suspense>
          </main>
        </ScrollContainerContext.Provider>
        <Toast />
        {desktop ? null : (
          <div className="relative z-10 border-t border-border px-4 py-2">
            <AskBar compact />
          </div>
        )}
        <NowPlayingBar />
        {desktop ? null : <TabBar />}
      </div>
      <Suspense fallback={null}>
        <Dialogs />
      </Suspense>
    </div>
  );
}
