import { playbackSettingsFrom } from '@renaissance/core';
import { Component, Suspense, useEffect } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import type { CastHost } from '../lib/cast/session';
import { castStore } from '../lib/cast/state';
import { castSupported, castWasOn, rememberCasting } from '../lib/cast/support';
import { reportError } from '../lib/errors';
import { i18n, useStrings, withStrings } from '../lib/i18n';
import { debug } from '../lib/log';
import { artworkUrl, getPlayer } from '../lib/player';
import { sessionStore } from '../lib/session';
import { settingsStore } from '../lib/settings';
import { toast } from '../lib/toast';
import { useStoreValue } from '../lib/useStore';
import { Icon } from './Icon';
import { focusRing } from './focus';

/**
 * What the cast code needs from the page, handed in rather than imported: the lazy chunk then
 * shares no module with the shell, which keeps the shell's chunks as they are (an import from it
 * re-split them, 1.4 kB).
 */
function host(): CastHost {
  return {
    player: getPlayer(),
    state: castStore,
    artworkUrl,
    settings: () => playbackSettingsFrom(settingsStore.get()),
    t: (key, options = {}) => i18n.t(key, options),
    toast,
    debug,
    serverUrl: () => sessionStore.get().session?.server.url ?? null,
    remember: rememberCasting,
  };
}

/** Casting itself (the SDK, the TV, the hand-back) arrives on the first press. */
function toggleCast(on: boolean): void {
  void withStrings(() => import('../lib/cast/session'), ['cast'])()
    .then((m) => (on ? m.stopCasting() : m.startCasting(host())))
    .catch((error: unknown) => reportError('cast', 'the cast code would not load', {}, error));
}

let rejoinTried = false;

/**
 * A page reloaded while it was casting rejoins the TV once its queue is back (`ready`), instead of
 * showing the TV as a choice while it plays on: the cast code loads and follows what the TV plays.
 * A song already playing here by then (nothing was restored, a song was tapped) wins: casting is
 * forgotten. Signing out (here or in another tab) ends casting, so the next user never drives the
 * TV the last one left playing.
 */
export function useCastRejoin(ready: boolean): void {
  useEffect(() => {
    if (!ready || rejoinTried || !castSupported() || !castWasOn()) return;
    rejoinTried = true;
    const { status } = getPlayer().snapshot;
    if (status === 'playing' || status === 'loading') {
      rememberCasting(false);
      return;
    }
    void withStrings(() => import('../lib/cast/session'), ['cast'])()
      .then((m) => m.rejoinCasting(host()))
      .catch((error: unknown) => reportError('cast', 'the cast code would not load', {}, error));
  }, [ready]);
  useEffect(
    () =>
      sessionStore.subscribe(({ status }) => {
        if (status !== 'signedOut') return;
        rememberCasting(false);
        if (castStore.get().status === 'off') return;
        void import('../lib/cast/session')
          .then((m) => m.endCasting())
          .catch((error: unknown) =>
            reportError('cast', 'the cast code would not load', {}, error),
          );
      }),
    [],
  );
}

/** For tests. */
export function resetCastRejoinForTests(): void {
  rejoinTried = false;
}

/**
 * The cast button (F51): an icon in the player bar (`icon`), or an icon over a label in the
 * now-playing action row (`action`). Blue while casting, named for the TV it plays on; pressing it
 * then brings the sound back to this device. Its strings are the `cast` namespace, fetched when the
 * button first shows.
 */
function CastControl({ variant }: { variant: 'icon' | 'action' }) {
  useStrings(['cast']);
  const { t } = useTranslation();
  const { status, device } = useStoreValue(castStore);
  const on = status === 'on';
  const label = on
    ? t('cast.stop', { device: device ?? t('cast.aTv') })
    : status === 'connecting'
      ? t('cast.connecting')
      : t('cast.start');
  const tone = on
    ? 'text-primary'
    : variant === 'icon'
      ? 'text-muted-foreground'
      : 'text-foreground';
  const shape =
    variant === 'icon'
      ? 'grid size-8 place-items-center rounded-pill hover:text-foreground'
      : 'flex flex-col items-center gap-1 rounded-sm px-2 py-1 text-caption';
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={on}
      aria-busy={status === 'connecting'}
      disabled={status === 'connecting'}
      title={label}
      onClick={() => toggleCast(on)}
      className={`min-h-6 min-w-6 shrink-0 disabled:cursor-progress ${shape} ${tone} ${focusRing}`}
    >
      <Icon name="cast" className={variant === 'icon' ? 'size-4' : 'size-5'} />
      {variant === 'action' ? (
        <span className="max-w-24 truncate">{on && device ? device : t('cast.label')}</span>
      ) : null}
    </button>
  );
}

/** A `cast` catalog that would not load (offline, a stale tab) hides the button, not the app. */
class HideOnError extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

/** The cast button where casting works (Chrome or Edge on a secure page), nothing elsewhere. */
export function CastButton({ variant }: { variant: 'icon' | 'action' }) {
  if (!castSupported()) return null;
  return (
    <HideOnError>
      <Suspense fallback={null}>
        <CastControl variant={variant} />
      </Suspense>
    </HideOnError>
  );
}
