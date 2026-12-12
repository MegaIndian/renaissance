import { formatBytes, isKeptSynced, keepStatus, quotaSummary } from '@renaissance/core';
import type { DownloadGroupView, DownloadQualitySetting } from '@renaissance/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { DOWNLOADS_HINT } from '../lib/downloaded';
import {
  browserDownloadBytes,
  clearDownloads,
  outdatedCount,
  redownloadOutdated,
  restoreDownloads,
  startDownloads,
  useDownloads,
  useWifiOnly,
} from '../lib/downloads';
import type { WifiOnlyState } from '../lib/downloads';
import { useSettings } from '../lib/mode';
import { useOffline } from '../lib/offline';
import { updateSettings } from '../lib/settings';
import { useStorageEstimate } from '../lib/storage-estimate';
import { toast } from '../lib/toast';
import { Artwork, colorIndex } from './Artwork';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { keepStatusText } from './KeepDownloaded';
import { focusRing } from './focus';

const wifiOnlyCaption: Record<WifiOnlyState['from'], Partial<Record<string, string>>> = {
  setting: { wifi: 'settings.wifiOnlySetWifi', cellular: 'settings.wifiOnlySetCellular' },
  browser: {
    wifi: 'settings.wifiOnlyReportsWifi',
    cellular: 'settings.wifiOnlyReportsCellular',
    offline: 'settings.wifiOnlyNoNetwork',
  },
  device: {},
};

/** True when this browser holds downloads (the hint the shell keeps), before any manager runs. */
function hinted(): boolean {
  try {
    return localStorage.getItem(DOWNLOADS_HINT) === '1';
  } catch {
    return false;
  }
}

/**
 * Settings > Downloads (F35): the quality new downloads keep, with an offer to download again the
 * songs kept at another one; Wi-Fi only, saying what this browser can and cannot tell; the space
 * the signed-in account's downloads take beside the browser's quota; the playlists kept downloaded
 * (F37) with their sizes and status; and Clear all.
 */
export function DownloadSettings() {
  const { t } = useTranslation();
  const settings = useSettings();
  const snapshot = useDownloads();
  const wifi = useWifiOnly();
  const offline = useOffline();
  const { estimate, refresh } = useStorageEstimate();
  const [confirm, setConfirm] = useState<'clear' | 'redownload' | null>(null);
  // The manager reads the manifest; only where this browser holds downloads.
  useEffect(() => {
    if (hinted()) void startDownloads();
  }, []);
  useEffect(refresh, [snapshot.bytes]); // eslint-disable-line react-hooks/exhaustive-deps

  // Read on every render: the settings and the manifest both re-render this.
  const outdated = snapshot.ready ? outdatedCount() : 0;
  const songs = snapshot.done.size;
  const others = Math.max(0, browserDownloadBytes() - snapshot.bytes);
  const summary = quotaSummary(estimate, snapshot.bytes);
  // Every song of the account's downloads, finished, partly downloaded or waiting.
  const held = new Set(snapshot.groups.flatMap((view) => view.group.trackIds)).size;
  const caption = wifiOnlyCaption[wifi.from][wifi.network] ?? 'settings.wifiOnlyCannotTell';
  const kept = snapshot.groups.filter((view) => isKeptSynced(view.group.kind));
  const network = { offline, wifiAllowed: wifi.allowed, full: snapshot.failure === 'quota' };

  const qualityOptions: { value: DownloadQualitySetting; label: string }[] = [
    { value: 'streaming', label: t('settings.downloadQualityStreaming') },
    { value: 'original', label: t('settings.downloadQualityOriginal') },
    { value: 'high', label: t('settings.qualityHigh') },
    { value: 'medium', label: t('settings.qualityMedium') },
    { value: 'low', label: t('settings.qualityLow') },
  ];

  const redownload = () => {
    setConfirm(null);
    redownloadOutdated().then(
      (count) => toast(t('settings.redownloadStarted', { count })),
      () => toast(t('settings.redownloadFailed'), { tone: 'danger' }),
    );
  };

  const clear = () => {
    setConfirm(null);
    clearDownloads().then(
      (undo) =>
        toast(t('settings.cleared'), {
          ...(undo.length
            ? {
                undo: () =>
                  void restoreDownloads(undo).then((ok) => {
                    if (!ok) toast(t('settings.clearUndoFailed'), { tone: 'danger' });
                  }),
              }
            : {}),
        }),
      () => toast(t('settings.clearFailed'), { tone: 'danger' }),
    );
  };

  return (
    <>
      <label className="flex flex-col gap-1 text-label font-medium" htmlFor="download-quality">
        {t('settings.downloadQuality')}
        <select
          id="download-quality"
          value={settings.downloadQuality}
          onChange={(e) =>
            updateSettings({ downloadQuality: e.target.value as DownloadQualitySetting })
          }
          className={`min-h-6 min-w-0 max-w-full rounded-sm border border-input-border bg-background px-2 py-1.5 text-body font-normal text-foreground ${focusRing}`}
        >
          {qualityOptions.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <p className="text-caption text-muted-foreground">{t('settings.downloadQualityHelp')}</p>
      {outdated > 0 ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="flex-1 text-caption text-muted-foreground" data-testid="download-outdated">
            {t('settings.downloadOutdated', { count: outdated })}
          </p>
          <Button tone="secondary" onClick={() => setConfirm('redownload')}>
            {t('settings.redownload')}
          </Button>
        </div>
      ) : null}

      <label className="flex items-start gap-3 text-body" htmlFor="download-wifi-only">
        <span className="grid size-6 shrink-0 place-items-center">
          <input
            id="download-wifi-only"
            type="checkbox"
            checked={settings.downloadWifiOnly}
            onChange={(e) => updateSettings({ downloadWifiOnly: e.target.checked })}
            className={`size-4 accent-primary ${focusRing}`}
          />
        </span>
        <span className="flex flex-col">
          <span className="font-medium">{t('settings.wifiOnly')}</span>
          <span className="text-caption text-muted-foreground">{t(caption)}</span>
        </span>
      </label>
      {!wifi.allowed && wifi.network !== 'offline' && !offline ? (
        <p role="status" className="text-caption text-muted-foreground">
          {t('settings.wifiOnlyWaiting')}
        </p>
      ) : null}

      <div className="flex flex-col gap-1" data-testid="download-storage">
        <p className="text-body">
          {t('settings.downloadsUsed', { size: formatBytes(snapshot.bytes), count: songs })}
        </p>
        {others > 0 ? (
          <p className="text-caption text-muted-foreground">
            {t('settings.downloadsOthers', { size: formatBytes(others) })}
          </p>
        ) : null}
        <p className="text-caption text-muted-foreground">
          {summary.quota
            ? t('downloads.usedOfQuota', {
                used: formatBytes(summary.used),
                quota: formatBytes(summary.quota),
              })
            : t('downloads.quotaUnknown')}
        </p>
      </div>
      {kept.length ? (
        <section className="flex flex-col gap-2" aria-labelledby="kept-playlists">
          <h3 id="kept-playlists" className="text-label font-medium">
            {t('downloads.kept')}
          </h3>
          <p className="text-caption text-muted-foreground">{t('downloads.keptHelp')}</p>
          <ul className="flex flex-col gap-1" data-testid="kept-playlists">
            {kept.map((view) => (
              <KeptRow
                key={view.group.key}
                view={view}
                status={keepStatusText(keepStatus(view, network), t)}
              />
            ))}
          </ul>
        </section>
      ) : null}
      {snapshot.groups.length ? (
        <div>
          <Button tone="secondary" onClick={() => setConfirm('clear')}>
            {t('settings.clearDownloads')}
          </Button>
        </div>
      ) : null}

      {confirm === 'clear' ? (
        <Dialog
          title={t('settings.clearTitle')}
          description={t('settings.clearBody', {
            count: held,
            size: formatBytes(snapshot.bytes),
          })}
          onClose={() => setConfirm(null)}
        >
          <div className="flex flex-wrap justify-end gap-2">
            <Button tone="secondary" onClick={() => setConfirm(null)}>
              {t('settings.cancel')}
            </Button>
            <Button tone="danger" onClick={clear}>
              {t('settings.clearConfirm')}
            </Button>
          </div>
        </Dialog>
      ) : null}
      {confirm === 'redownload' ? (
        <Dialog
          title={t('settings.redownloadTitle', { count: outdated })}
          description={t('settings.redownloadBody')}
          onClose={() => setConfirm(null)}
        >
          <div className="flex flex-wrap justify-end gap-2">
            <Button tone="secondary" onClick={() => setConfirm(null)}>
              {t('settings.cancel')}
            </Button>
            <Button tone="primary" onClick={redownload}>
              {t('settings.redownload')}
            </Button>
          </div>
        </Dialog>
      ) : null}
    </>
  );
}

/** One kept playlist in Settings > Downloads: its name (a link to it), size and status. */
function KeptRow({ view, status }: { view: DownloadGroupView; status: string }) {
  const { t } = useTranslation();
  const { group } = view;
  return (
    <li className="flex items-center gap-3 rounded-md border border-border bg-card p-2">
      <Artwork imageId={group.imageId} label={group.name} index={colorIndex(group.id)} size="xs" />
      <div className="flex min-w-0 flex-1 flex-col">
        <Link
          to={`/playlist/${encodeURIComponent(group.id)}`}
          className={`truncate text-body font-medium hover:underline ${focusRing}`}
        >
          {group.name}
        </Link>
        <span className="truncate text-caption text-muted-foreground">
          {[t('downloads.keptSize', { size: formatBytes(view.bytes) }), status].join(' · ')}
        </span>
      </div>
    </li>
  );
}
