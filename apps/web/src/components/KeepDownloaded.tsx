import { keepStatus } from '@renaissance/core';
import type { DownloadKind, KeepStatus, Track } from '@renaissance/core';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { downloadsSupported } from '../lib/downloaded';
import {
  download,
  removeDownload,
  resumeDownload,
  retryDownload,
  startDownloads,
  useDownloadGroup,
  useWifiOnly,
} from '../lib/downloads';
import { useOffline } from '../lib/offline';
import { toast } from '../lib/toast';
import { Button } from './Button';
import { focusRing } from './focus';

const statusKey: Record<Exclude<KeepStatus['kind'], 'synced'>, string> = {
  toDownload: 'downloads.keepToDownload',
  waitingForWifi: 'downloads.keepWaitingForWifi',
  offline: 'downloads.keepOffline',
  paused: 'downloads.keepPaused',
  failed: 'downloads.keepFailed',
};

/** The words for a kept playlist's status (F37), on its page and in Settings. */
export function keepStatusText(status: KeepStatus, t: TFunction): string {
  return status.kind === 'synced'
    ? t('downloads.keepSynced')
    : t(statusKey[status.kind], { count: status.count });
}

/** A kept download's status, read from the queue, the connection and Wi-Fi only. */
export function useKeepStatus(kind: DownloadKind, id: string): KeepStatus | null {
  const view = useDownloadGroup(kind, id);
  const offline = useOffline();
  const wifi = useWifiOnly();
  return view ? keepStatus(view, { offline, wifiAllowed: wifi.allowed }) : null;
}

/**
 * Keep downloaded (F37), on a playlist's page: on, every song of the playlist downloads under the
 * download quality and Wi-Fi only, and the download follows the playlist on the server at each
 * library sync; off, the download is removed (songs another download holds stay), with an undo.
 * Under it, the status: synced, how many songs are left, or why they wait. Nothing where the
 * browser cannot keep files.
 */
export function KeepDownloaded({
  kind = 'playlist',
  id,
  name,
  imageId,
  tracks,
}: {
  kind?: DownloadKind;
  id: string;
  name: string;
  imageId?: string | undefined;
  tracks: readonly Track[];
}) {
  const { t } = useTranslation();
  const view = useDownloadGroup(kind, id);
  const status = useKeepStatus(kind, id);
  // Between the tap and the manager's answer, the switch shows what was asked.
  const [pending, setPending] = useState<boolean | null>(null);
  if (!downloadsSupported()) return null;
  const on = pending ?? !!view;
  const key = view?.group.key;

  const turnOn = () => {
    setPending(true);
    void startDownloads()
      .then(() => download({ kind, id, name, imageId }, tracks))
      .then(
        (ok) =>
          toast(
            t(ok ? 'downloads.keepOn' : 'downloads.keepOnFailed', { name }),
            ok ? {} : { tone: 'danger' },
          ),
        () => toast(t('downloads.keepOnFailed', { name }), { tone: 'danger' }),
      )
      .finally(() => setPending(null));
  };

  const turnOff = () => {
    if (!key) return;
    setPending(false);
    removeDownload(key)
      .then(
        (undo) =>
          toast(t('downloads.keepOff', { name }), {
            ...(undo && undo.tracks.length
              ? { undo: () => void download(undo.target, undo.tracks) }
              : {}),
          }),
        () => toast(t('downloads.removeFailed', { name }), { tone: 'danger' }),
      )
      .finally(() => setPending(null));
  };

  return (
    <div className="flex flex-col gap-1" data-testid="keep-downloaded">
      <label className="flex items-center gap-2 text-body" htmlFor={`keep-${kind}-${id}`}>
        <span className="grid size-6 shrink-0 place-items-center">
          <input
            id={`keep-${kind}-${id}`}
            type="checkbox"
            role="switch"
            checked={on}
            disabled={pending !== null || (!on && !tracks.length)}
            aria-describedby={`keep-${kind}-${id}-status`}
            onChange={(e) => (e.target.checked ? turnOn() : turnOff())}
            className={`size-4 accent-primary ${focusRing}`}
          />
        </span>
        <span className="font-medium">{t('downloads.keep')}</span>
      </label>
      <div
        id={`keep-${kind}-${id}-status`}
        className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground"
      >
        {status && pending === null ? (
          <>
            <span role="status">{keepStatusText(status, t)}</span>
            {key && (status.kind === 'paused' || status.kind === 'failed') ? (
              <Button
                tone="ghost"
                className="min-h-0 px-2 py-0.5 text-caption"
                onClick={() =>
                  void (status.kind === 'paused' ? resumeDownload(key) : retryDownload(key))
                }
              >
                {t(status.kind === 'paused' ? 'downloads.resume' : 'downloads.retry')}
              </Button>
            ) : null}
          </>
        ) : on ? null : (
          <span>{t('downloads.keepHelp')}</span>
        )}
      </div>
    </div>
  );
}
