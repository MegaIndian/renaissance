import { supportedLanguages } from '@renaissance/core/i18n';
import type { Language } from '@renaissance/core/i18n';
import type { Settings as SettingsValue, StreamingQuality } from '@renaissance/core';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

import { appCommit, appVersion, exportDiagnostics } from '../lib/diagnostics';
import { reportError } from '../lib/errors';
import { setLanguage } from '../lib/i18n';
import { refreshLibrary } from '../lib/library';
import { useSettings } from '../lib/mode';
import { networkFor } from '../lib/network';
import { getPlayer } from '../lib/player';
import { useLibrary, useSession } from '../lib/queries';
import { signOut } from '../lib/session';
import { updateSettings } from '../lib/settings';
import { toast } from '../lib/toast';
import { usePlayer } from '../lib/usePlayer';
import { setRememberVolume } from '../lib/volume';
import { Button } from '../components/Button';
import { ErrorLog } from '../components/ErrorLog';
import { SegmentedControl } from '../components/SegmentedControl';
import { SyncStatus } from '../components/SyncStatus';
import { focusRing } from '../components/focus';

/**
 * Settings (F67, F84 switch, F27 quality, F66 language, F5 token note), one card per section:
 * appearance (mode, theme, language), playback (volume, remembered volume, album-aware shuffle),
 * audio and downloads (rows for what is coming later, so the layout is whole), network (quality per
 * network and the override), server and account, library, diagnostics (version, build, figures,
 * export log, error log) and about. The page is its own chunk (router.tsx).
 */
export function Settings() {
  const { t, i18n } = useTranslation();
  const settings = useSettings();
  const session = useSession();
  const { snapshot, ready, sync } = useLibrary();
  // No count line while the cache is read or the first sync runs over an empty cache: it would say 0.
  const showCount =
    ready &&
    sync.status !== 'loading' &&
    !(sync.status === 'syncing' && !snapshot.syncedAt) &&
    !(sync.status === 'error' && !snapshot.syncedAt);
  const navigate = useNavigate();
  const { volume } = usePlayer();
  const [exporting, setExporting] = useState(false);
  const signedIn = session.status === 'signedIn' && !!session.session;
  const lastRefresh = snapshot.syncedAt
    ? new Date(snapshot.syncedAt).toLocaleString(i18n.language, {
        dateStyle: 'medium',
        timeStyle: 'short',
      })
    : t('settings.diagnosticsNever');
  const counts = [
    t('library.tracksCount', { count: snapshot.tracks.length }),
    t('library.albumsCount', { count: snapshot.albums.length }),
    t('library.artistsCount', { count: snapshot.artists.length }),
  ];
  const exportLog = (): void => {
    setExporting(true);
    exportDiagnostics()
      .then((name) => toast(t('settings.exportLogDone', { name })))
      .catch((error: unknown) => {
        reportError('diagnostics', 'the log export failed', {}, error);
        toast(t('settings.exportLogFailed'), { tone: 'danger' });
      })
      .finally(() => setExporting(false));
  };
  const language = (supportedLanguages as readonly string[]).includes(i18n.language)
    ? (i18n.language as Language)
    : 'en';
  const qualityOptions: { value: StreamingQuality; label: string }[] = [
    { value: 'lossless', label: t('settings.qualityLossless') },
    { value: 'high', label: t('settings.qualityHigh') },
    { value: 'medium', label: t('settings.qualityMedium') },
    { value: 'low', label: t('settings.qualityLow') },
  ];
  // The class playback uses right now, the override included.
  const network = networkFor(settings);
  const networkName =
    network === 'wifi'
      ? t('settings.networkWifiName')
      : network === 'cellular'
        ? t('settings.networkCellularName')
        : t('settings.networkUnknownName');
  const select = (
    id: string,
    label: string,
    value: string,
    options: { value: string; label: string }[],
    onChange: (v: string) => void,
  ) => (
    <label className="flex flex-col gap-1 text-label font-medium" htmlFor={id}>
      {label}
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={`min-h-6 min-w-0 max-w-full rounded-sm border border-input-border bg-background px-2 py-1.5 text-body font-normal text-foreground ${focusRing}`}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className="mx-auto flex max-w-xl flex-col gap-6">
      <h1 className="text-heading font-semibold">{t('settings.title')}</h1>

      <Section title={t('settings.appearance')}>
        <Captioned id="mode-label" label={t('settings.mode')}>
          <SegmentedControl
            label={t('settings.mode')}
            labelledBy="mode-label"
            value={settings.mode}
            options={[
              { value: 'simple', label: t('settings.modeSimple') },
              { value: 'advanced', label: t('settings.modeAdvanced') },
            ]}
            onChange={(mode: SettingsValue['mode']) => updateSettings({ mode })}
          />
        </Captioned>
        <p className="text-caption text-muted-foreground">{t('settings.modeHelp')}</p>
        <Captioned id="theme-label" label={t('settings.theme')}>
          <SegmentedControl
            label={t('settings.theme')}
            labelledBy="theme-label"
            value={settings.theme}
            options={[
              { value: 'system', label: t('settings.themeSystem') },
              { value: 'dark', label: t('settings.themeDark') },
              { value: 'light', label: t('settings.themeLight') },
            ]}
            onChange={(theme: SettingsValue['theme']) => updateSettings({ theme })}
          />
        </Captioned>
        <Captioned id="language-label" label={t('settings.language')}>
          <SegmentedControl
            label={t('settings.language')}
            labelledBy="language-label"
            value={language}
            options={supportedLanguages.map((lng) => ({ value: lng, label: t(`language.${lng}`) }))}
            onChange={(lng: Language) => {
              // The choice is stored once the strings are in; a failed fetch leaves it as it was.
              void setLanguage(lng).then((ok) => {
                if (ok) updateSettings({ language: lng });
              });
            }}
          />
        </Captioned>
      </Section>

      <Section title={t('settings.playback')}>
        <div className="flex flex-col gap-1">
          <label className="text-label font-medium" htmlFor="settings-volume">
            {t('player.volume')}
          </label>
          <span className="flex items-center gap-3">
            <input
              id="settings-volume"
              type="range"
              min={0}
              max={100}
              step={1}
              value={Math.round(volume * 100)}
              onChange={(e) => getPlayer().setVolume(Number(e.target.value) / 100)}
              className={`h-6 min-w-0 flex-1 accent-primary ${focusRing}`}
            />
            <output
              htmlFor="settings-volume"
              className="w-10 shrink-0 text-right text-caption text-muted-foreground tabular-nums"
            >
              {volume.toLocaleString(i18n.language, {
                style: 'percent',
                maximumFractionDigits: 0,
                numberingSystem: 'latn',
              })}
            </output>
          </span>
        </div>
        <Toggle
          id="remember-volume"
          label={t('settings.rememberVolume')}
          help={t('settings.rememberVolumeHelp')}
          checked={settings.rememberVolume}
          onChange={setRememberVolume}
        />
        <Toggle
          id="album-aware"
          label={t('settings.albumAwareShuffle')}
          help={t('settings.albumAwareShuffleHelp')}
          checked={settings.albumAwareShuffle}
          onChange={(albumAwareShuffle) => updateSettings({ albumAwareShuffle })}
        />
      </Section>

      <Section title={t('settings.audio')}>
        <Later id="audio-eq" label={t('settings.audioEqualizer')} />
        <Later id="audio-loudness" label={t('settings.audioLoudness')} />
        <Later id="audio-crossfade" label={t('settings.audioCrossfade')} />
      </Section>

      <Section title={t('settings.downloads')}>
        <Later id="downloads-quality" label={t('settings.downloadsQuality')} />
        <Later id="downloads-wifi" label={t('settings.downloadsWifiOnly')} />
      </Section>

      <Section title={t('settings.network')}>
        {select(
          'wifi-quality',
          t('settings.wifiQuality'),
          settings.wifiQuality,
          qualityOptions,
          (v) => updateSettings({ wifiQuality: v as StreamingQuality }),
        )}
        {select(
          'cellular-quality',
          t('settings.cellularQuality'),
          settings.cellularQuality,
          qualityOptions,
          (v) => updateSettings({ cellularQuality: v as StreamingQuality }),
        )}
        <p className="text-caption text-muted-foreground">{t('settings.qualityHelp')}</p>
        <Captioned id="network-label" label={t('settings.connection')}>
          <SegmentedControl
            label={t('settings.connection')}
            labelledBy="network-label"
            value={settings.network}
            options={[
              { value: 'auto', label: t('settings.networkAuto') },
              { value: 'wifi', label: t('settings.networkWifi') },
              { value: 'cellular', label: t('settings.networkCellular') },
            ]}
            onChange={(network: SettingsValue['network']) => updateSettings({ network })}
          />
        </Captioned>
        <p className="text-caption text-muted-foreground">
          {t('settings.networkNow', { kind: networkName })}
        </p>
      </Section>

      <Section title={t('settings.servers')}>
        {signedIn && session.session ? (
          <>
            <p className="text-body">
              {t('signIn.signedInAs', { name: session.session.userName })}
            </p>
            <p className="text-caption text-muted-foreground">
              {t('settings.server')}: {session.session.server.url}
            </p>
            <p className="text-caption text-muted-foreground">
              {t('signIn.tokenStorage')}:{' '}
              {session.vault === 'plain'
                ? t('signIn.tokenPlain')
                : session.vault === 'none'
                  ? t('signIn.tokenNone')
                  : t('signIn.tokenEncrypted')}
            </p>
            <p className="text-caption text-muted-foreground">{t('signIn.signOutClears')}</p>
            <p className="text-caption text-muted-foreground">{t('signIn.perPerson')}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                tone="secondary"
                onClick={() => {
                  void signOut().then(() => navigate('/sign-in'));
                }}
              >
                {t('signIn.signOut')}
              </Button>
            </div>
          </>
        ) : (
          <Button tone="primary" onClick={() => void navigate('/sign-in')}>
            {t('signIn.submit')}
          </Button>
        )}
      </Section>

      {signedIn ? (
        <Section title={t('settings.library')}>
          {showCount ? (
            <p className="text-caption text-muted-foreground">{counts.join(' · ')}</p>
          ) : null}
          <div className="flex items-center gap-3">
            <Button tone="secondary" onClick={() => void refreshLibrary({ full: true })}>
              {t('library.rebuild')}
            </Button>
            <SyncStatus />
          </div>
        </Section>
      ) : null}

      <Section title={t('settings.diagnostics')}>
        <p className="text-body">{t('settings.version', { version: appVersion })}</p>
        <dl className="flex flex-col gap-1 text-caption">
          <Fact
            label={t('settings.diagnosticsCommit')}
            value={appCommit ?? t('settings.diagnosticsUnknown')}
          />
          <Fact
            label={t('settings.server')}
            value={
              signedIn && session.session
                ? session.session.server.url
                : t('settings.diagnosticsUnknown')
            }
          />
          {signedIn && showCount ? (
            <Fact label={t('settings.library')} value={counts.join(' · ')} />
          ) : null}
          {signedIn ? (
            <Fact label={t('settings.diagnosticsLastRefresh')} value={lastRefresh} />
          ) : null}
        </dl>
        <p className="text-caption text-muted-foreground">{t('settings.exportLogHelp')}</p>
        <div className="flex flex-wrap gap-2">
          <Button tone="secondary" disabled={exporting} onClick={exportLog}>
            {t('settings.exportLog')}
          </Button>
        </div>
        <h3 className="text-label font-medium">{t('settings.errorLog')}</h3>
        <ErrorLog />
      </Section>

      <Section title={t('settings.about')}>
        <p className="text-body">{t('settings.version', { version: appVersion })}</p>
        <p className="text-caption text-muted-foreground">{t('settings.licence')}</p>
      </Section>
    </div>
  );
}

/** A visible caption over a control group, the same `text-label` the quality selects carry (design AC). */
function Captioned({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span id={id} className="text-label font-medium">
        {label}
      </span>
      {children}
    </div>
  );
}

/** A checkbox row: the label in body-strong, what it does in a caption under it. */
function Toggle({
  id,
  label,
  help,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  help: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex items-start gap-3 text-body" htmlFor={id}>
      <span className="grid size-6 shrink-0 place-items-center">
        <input
          id={id}
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          className={`size-4 accent-primary ${focusRing}`}
        />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="font-medium">{label}</span>
        <span className="text-caption text-muted-foreground">{help}</span>
      </span>
    </label>
  );
}

/** A setting that is not built yet: shown so the layout is whole, switched off, never blue (rule 1). */
function Later({ id, label }: { id: string; label: string }) {
  const { t } = useTranslation();
  return (
    <label className="flex items-start gap-3 text-body text-muted-foreground" htmlFor={id}>
      <span className="grid size-6 shrink-0 place-items-center">
        <input
          id={id}
          type="checkbox"
          disabled
          aria-describedby={`${id}-later`}
          className="size-4 cursor-not-allowed"
        />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="font-medium">{label}</span>
        <span id={`${id}-later`} className="text-caption">
          {t('settings.comingLater')}
        </span>
      </span>
    </label>
  );
}

/** One line of Diagnostics: the name, then the figure, which may wrap (a long server address). */
function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-wrap gap-x-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-all text-foreground">{value}</dd>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section
      className="flex flex-col gap-3 rounded-md border border-border bg-card p-4"
      aria-label={title}
    >
      <h2 className="text-title font-semibold">{title}</h2>
      {children}
    </section>
  );
}
