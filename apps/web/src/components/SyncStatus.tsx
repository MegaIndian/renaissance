import { useTranslation } from 'react-i18next';

import { refreshLibrary } from '../lib/library';
import { useOffline, useOfflineHint } from '../lib/offline';
import { useLibrary } from '../lib/queries';
import { relativeTime } from '../lib/time';
import { Icon } from './Icon';
import { focusRing } from './focus';

/** One quiet line: what the library sync is doing, when it last finished, and a refresh button. */
export function SyncStatus() {
  const { t, i18n } = useTranslation();
  const { sync, snapshot } = useLibrary();
  // Offline (Q19) nothing refreshes: no "Loading…", the time of the last refresh itself, and the
  // button is off.
  const offline = useOffline();
  const hint = useOfflineHint();
  let text: string | null = null;
  if (offline) {
    if (snapshot.syncedAt) {
      const when = new Date(snapshot.syncedAt).toLocaleString(i18n.language, {
        dateStyle: 'medium',
        timeStyle: 'short',
      });
      text = t('library.syncedAt', { when });
    }
  } else if (sync.status === 'syncing' && sync.progress) {
    text = t('library.syncing', {
      done: sync.progress.done,
      total: sync.progress.total,
      kind: t(`library.kind${sync.progress.kind[0]?.toUpperCase()}${sync.progress.kind.slice(1)}`),
    });
  } else if (sync.status === 'syncing' || sync.status === 'loading') {
    text = snapshot.syncedAt ? t('player.loading') : t('library.syncingFirst');
  } else if (sync.status === 'error') {
    // No "last time" to fall back on when the very first sync failed.
    text = snapshot.syncedAt ? t('library.syncFailed') : t('library.firstSyncFailed');
  } else if (snapshot.syncedAt) {
    text = t('library.syncedAt', { when: relativeTime(snapshot.syncedAt, t) });
  }
  return (
    <div
      className="flex min-w-0 max-w-full flex-wrap items-center gap-2 text-caption text-muted-foreground"
      aria-live="polite"
    >
      {text ? <span className="truncate">{text}</span> : null}
      <button
        type="button"
        aria-label={t('library.refresh')}
        disabled={offline || sync.status === 'syncing'}
        title={hint || undefined}
        onClick={() => void refreshLibrary()}
        className={`grid size-6 min-h-6 min-w-6 place-items-center rounded-pill hover:text-foreground ${
          offline ? 'disabled:cursor-not-allowed disabled:opacity-50' : 'disabled:cursor-wait'
        } ${focusRing}`}
      >
        <Icon
          name="refresh"
          className={`size-3.5 ${sync.status === 'syncing' && !offline ? 'animate-spin' : ''}`}
        />
      </button>
    </div>
  );
}
