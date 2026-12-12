import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { desktopBridge } from '../lib/desktop-bridge';
import { Button } from './Button';
import { Section } from './SettingsSection';
import { focusRing } from './focus';

/**
 * Settings that exist only in the desktop app (ADR 0024): open at login and the download folder.
 * Rendered by Settings only when the bridge is there; its own chunk with the `desktop` strings.
 */
export function DesktopSettings() {
  const { t } = useTranslation();
  const bridge = desktopBridge();
  const [autostart, setAutostart] = useState<boolean | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  // Said here rather than in a toast: importing the toast store into this chunk splits core's chunk
  // out of the shell's (about +0.8 kB on the first load).
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    bridge.getAutostart().then(
      (on) => live && setAutostart(on),
      () => live && setAutostart(false),
    );
    // Read again on focus: a download may have asked for the folder while Settings stayed open.
    const readFolder = (): void => {
      bridge.downloadFolder().then(
        (path) => live && setFolder(path),
        () => undefined,
      );
    };
    readFolder();
    window.addEventListener('focus', readFolder);
    return () => {
      live = false;
      window.removeEventListener('focus', readFolder);
    };
  }, [bridge]);

  if (!bridge) return null;

  const changeAutostart = (enabled: boolean): void => {
    setAutostart(enabled);
    setFailed(false);
    bridge.setAutostart(enabled).then(setAutostart, () => {
      setAutostart(!enabled);
      setFailed(true);
    });
  };

  return (
    <Section title={t('desktop.title')}>
      <label className="flex items-start gap-3 text-body" htmlFor="open-at-login">
        <span className="grid size-6 shrink-0 place-items-center">
          <input
            id="open-at-login"
            type="checkbox"
            checked={autostart ?? false}
            disabled={autostart === null}
            onChange={(e) => changeAutostart(e.target.checked)}
            className={`size-4 accent-primary ${focusRing}`}
          />
        </span>
        <span className="flex flex-col">
          <span className="font-medium">{t('desktop.openAtLogin')}</span>
          <span className="text-caption text-muted-foreground">{t('desktop.openAtLoginHelp')}</span>
        </span>
      </label>
      {failed ? (
        <p role="alert" className="text-caption text-danger">
          {t('desktop.openAtLoginFailed')}
        </p>
      ) : null}
      <div className="flex flex-col gap-1">
        <span className="text-label font-medium">{t('desktop.downloadFolder')}</span>
        <p className="break-all text-caption text-muted-foreground">
          {folder ?? t('desktop.downloadFolderNone')}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            tone="secondary"
            onClick={() => {
              bridge.chooseDownloadFolder().then(
                (path) => path && setFolder(path),
                () => undefined,
              );
            }}
          >
            {t('desktop.chooseFolder')}
          </Button>
        </div>
      </div>
    </Section>
  );
}
