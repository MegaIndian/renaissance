import { formatBytes, quotaSummary } from '@renaissance/core';
import type { DownloadGroupView, DownloadKind, StorageEstimate } from '@renaissance/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { downloadsSupported } from '../lib/downloaded';
import {
  download,
  pauseDownload,
  removeDownload,
  resumeDownload,
  retryDownload,
  startDownloads,
  useDownloads,
} from '../lib/downloads';
import { toast } from '../lib/toast';
import { Artwork, colorIndex } from '../components/Artwork';
import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';

const kindKey: Record<DownloadKind, string> = {
  album: 'downloads.kindAlbum',
  playlist: 'downloads.kindPlaylist',
  artist: 'downloads.kindArtist',
  track: 'downloads.kindTrack',
};

const statusKey = {
  queued: 'downloads.statusQueued',
  downloading: 'downloads.statusDownloading',
  paused: 'downloads.statusPaused',
  failed: 'downloads.statusFailed',
  done: 'downloads.statusDone',
} as const;

const failureKey = {
  quota: 'downloads.failedQuota',
  http: 'downloads.failedHttp',
  network: 'downloads.failedNetwork',
} as const;

/** What the browser says about this site's storage; `null` until it answers or when it cannot. */
function useStorage(): {
  estimate: StorageEstimate | null;
  persisted: boolean | null;
  refresh: () => void;
} {
  const [estimate, setEstimate] = useState<StorageEstimate | null>(null);
  const [persisted, setPersisted] = useState<boolean | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
    storage
      ?.estimate?.()
      .then((e) => live && setEstimate(e))
      .catch(() => undefined);
    storage
      ?.persisted?.()
      .then((p) => live && setPersisted(p))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [tick]);
  return { estimate, persisted, refresh: () => setTick((n) => n + 1) };
}

/**
 * Downloads (F34, F38): what this browser keeps for offline play, each with its size and, while it
 * downloads, a progress bar with pause, resume, retry and remove; above them the space the downloads
 * take, what the browser allows (`navigator.storage.estimate()`), and a switch asking it to keep the
 * files when space runs low (`navigator.storage.persist()`).
 */
export function Downloads() {
  const { t } = useTranslation();
  const supported = downloadsSupported();
  const snapshot = useDownloads();
  const { estimate, persisted, refresh } = useStorage();
  useEffect(() => {
    if (supported) void startDownloads();
  }, [supported]);
  // Space changes as files arrive or go: ask again whenever the total does.
  useEffect(refresh, [snapshot.bytes]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!supported) {
    return (
      <div className="mx-auto flex max-w-2xl flex-col gap-4">
        <h1 className="text-heading font-semibold">{t('downloads.title')}</h1>
        <EmptyState
          title={t('downloads.unsupported')}
          description={t('downloads.unsupportedHelp')}
        />
      </div>
    );
  }

  const summary = quotaSummary(estimate, snapshot.bytes);
  const persist = () => {
    void navigator.storage
      .persist()
      .then((ok) => {
        toast(ok ? t('downloads.persisted') : t('downloads.persistRefused'), {
          tone: ok ? 'info' : 'danger',
        });
        refresh();
      })
      .catch(() => toast(t('downloads.persistRefused'), { tone: 'danger' }));
  };

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-4">
      <h1 className="text-heading font-semibold">{t('downloads.title')}</h1>

      <section
        aria-label={t('downloads.storage')}
        className="flex flex-col gap-3 rounded-md border border-border bg-card p-4"
      >
        <h2 className="text-title font-semibold">{t('downloads.storage')}</h2>
        <p className="text-body">
          {t('downloads.usedByDownloads', { size: formatBytes(summary.downloads) })}
        </p>
        {summary.quota ? (
          <>
            <div
              role="meter"
              aria-label={t('downloads.usage')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(summary.fraction * 100)}
              className="h-1.5 w-full overflow-hidden rounded-pill bg-muted"
            >
              <div
                className="h-full bg-foreground/60"
                style={{ width: `${Math.max(1, summary.fraction * 100)}%` }}
              />
            </div>
            <p className="text-caption text-muted-foreground">
              {t('downloads.usedOfQuota', {
                used: formatBytes(summary.used),
                quota: formatBytes(summary.quota),
              })}
            </p>
          </>
        ) : (
          <p className="text-caption text-muted-foreground">{t('downloads.quotaUnknown')}</p>
        )}
        {persisted === null ? null : (
          <div className="flex flex-wrap items-center gap-3">
            <p className="flex-1 text-caption text-muted-foreground">
              {persisted ? t('downloads.persistent') : t('downloads.notPersistent')}
            </p>
            {persisted ? null : (
              <Button tone="secondary" onClick={persist}>
                {t('downloads.makePersistent')}
              </Button>
            )}
          </div>
        )}
      </section>

      {snapshot.failure === 'quota' ? (
        <p role="alert" className="rounded-md border border-danger p-3 text-body">
          {t('downloads.full')}
        </p>
      ) : null}

      {snapshot.ready && snapshot.groups.length === 0 ? (
        <EmptyState title={t('downloads.empty')} description={t('downloads.emptyHelp')} />
      ) : (
        <ul aria-label={t('downloads.list')} className="flex flex-col gap-2">
          {[...snapshot.groups].reverse().map((view) => (
            <li key={view.group.key}>
              <DownloadItem view={view} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function DownloadItem({ view }: { view: DownloadGroupView }) {
  const { t } = useTranslation();
  const { group, status } = view;
  const name = group.name || t(kindKey[group.kind]);
  const line = [
    t(kindKey[group.kind]),
    status === 'done' ? null : t('downloads.songs', { done: view.done, total: view.total }),
    formatBytes(view.bytes),
  ]
    .filter(Boolean)
    .join(' · ');
  const state =
    status === 'failed' && view.failure
      ? `${t(statusKey.failed)}: ${t(failureKey[view.failure])}`
      : t(statusKey[status]);
  const remove = () => {
    removeDownload(group.key).then(
      (undo) => {
        toast(t('downloads.removed', { name }), {
          ...(undo && undo.tracks.length
            ? { undo: () => void download(undo.target, undo.tracks) }
            : {}),
        });
      },
      () => toast(t('downloads.removeFailed', { name }), { tone: 'danger' }),
    );
  };
  return (
    <div className="flex flex-col gap-2 rounded-md border border-border bg-card p-3">
      <div className="flex items-center gap-3">
        <Artwork
          imageId={group.imageId}
          label={name}
          index={colorIndex(group.id)}
          size="xs"
          rounded={group.kind === 'artist' ? 'rounded-pill' : 'rounded-sm'}
        />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-body font-medium">{name}</span>
          <span className="truncate text-caption text-muted-foreground">{line}</span>
          <span className="truncate text-caption text-muted-foreground">{state}</span>
        </div>
      </div>
      {status === 'done' ? null : (
        <div
          role="progressbar"
          aria-label={t('downloads.progress', { name })}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.floor(view.progress * 100)}
          className="h-1 w-full overflow-hidden rounded-pill bg-muted"
        >
          <div
            className={`h-full ${status === 'downloading' ? 'bg-foreground/70' : 'bg-foreground/40'}`}
            style={{ width: `${view.progress * 100}%` }}
          />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {status === 'downloading' || status === 'queued' ? (
          <Button
            tone="secondary"
            className="min-h-6 py-1"
            aria-label={t('downloads.pauseItem', { name })}
            onClick={() => void pauseDownload(group.key)}
          >
            <Icon name="pause" className="size-3.5" />
            {t('downloads.pause')}
          </Button>
        ) : null}
        {status === 'paused' ? (
          <Button
            tone="secondary"
            className="min-h-6 py-1"
            aria-label={t('downloads.resumeItem', { name })}
            onClick={() => void resumeDownload(group.key)}
          >
            <Icon name="play" className="size-3.5" />
            {t('downloads.resume')}
          </Button>
        ) : null}
        {status === 'failed' ? (
          <Button
            tone="secondary"
            className="min-h-6 py-1"
            aria-label={t('downloads.retryItem', { name })}
            onClick={() => void retryDownload(group.key)}
          >
            <Icon name="refresh" className="size-3.5" />
            {t('downloads.retry')}
          </Button>
        ) : null}
        <Button
          tone="ghost"
          className="ml-auto min-h-6 py-1"
          aria-label={t('downloads.removeItem', { name })}
          onClick={remove}
        >
          <Icon name="trash" className="size-3.5" />
          {t('downloads.remove')}
        </Button>
      </div>
    </div>
  );
}
