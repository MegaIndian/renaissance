import type { DownloadKind, Track } from '@renaissance/core';
import { useTranslation } from 'react-i18next';

import { startDownload } from '../lib/download-actions';
import { downloadsSupported } from '../lib/downloaded';
import { pauseDownload, resumeDownload, retryDownload, useDownloadGroup } from '../lib/downloads';
import { useOfflineHint } from '../lib/offline';
import { Button, LinkButton } from './Button';
import { Icon } from './Icon';

/**
 * Download for an album, playlist or artist page (F34): Download, then the progress (a tap pauses),
 * Resume, Retry, and Downloaded (a link to the Downloads screen). Nothing where the browser cannot
 * keep files. `big` is simple mode's album button. Offline (Q19) nothing can be fetched: Download,
 * Resume and Retry are off, with the reason as their tooltip.
 */
export function DownloadButton({
  kind,
  id,
  name,
  subtitle,
  imageId,
  tracks,
  big = false,
}: {
  kind: DownloadKind;
  id: string;
  name: string;
  subtitle?: string | undefined;
  imageId?: string | undefined;
  tracks: readonly Track[];
  big?: boolean;
}) {
  const { t } = useTranslation();
  const view = useDownloadGroup(kind, id);
  const offline = useOfflineHint();
  const off = { disabled: offline !== null, title: offline || undefined };
  if (!downloadsSupported()) return null;
  const size = big ? 'px-5 py-3 text-title' : '';
  const key = view?.group.key;
  if (!view || !key) {
    return (
      <Button
        tone="secondary"
        className={size}
        {...off}
        disabled={off.disabled || !tracks.length}
        onClick={() => startDownload({ kind, id, name, subtitle, imageId }, tracks, t)}
      >
        <Icon name="download" className="size-4" />
        {t('download.download')}
      </Button>
    );
  }
  if (view.status === 'done') {
    return (
      <LinkButton tone="secondary" className={size} to="/downloads">
        <Icon name="check" className="size-4" />
        {t('download.done')}
      </LinkButton>
    );
  }
  if (view.status === 'paused' || view.status === 'failed') {
    const paused = view.status === 'paused';
    return (
      <Button
        tone="secondary"
        className={size}
        {...off}
        onClick={() => void (paused ? resumeDownload(key) : retryDownload(key))}
      >
        <Icon name={paused ? 'play' : 'refresh'} className="size-4" />
        {t(paused ? 'download.resume' : 'download.retry')}
      </Button>
    );
  }
  const percent = Math.floor(view.progress * 100);
  const label =
    view.status === 'queued' ? t('download.queued') : t('download.downloading', { percent });
  return (
    <Button
      tone="secondary"
      className={size}
      aria-label={`${label}, ${t('download.pause')}`}
      onClick={() => void pauseDownload(key)}
    >
      <Icon name="pause" className="size-4" />
      {label}
    </Button>
  );
}
