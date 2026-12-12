import { HubClientError } from '@renaissance/core';
import type { ErrorLogRow } from '@renaissance/core';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { localErrorsStore } from '../lib/errors';
import { hubStore } from '../lib/hub';
import { toast } from '../lib/toast';
import { useStoreValue } from '../lib/useStore';
import { Button } from './Button';

/**
 * Settings, Error log: what the player and the hub logged, newest first, read from the hub; this
 * browser's own when the hub cannot be reached. Copy puts it on the clipboard to paste anywhere.
 */
export function ErrorLog() {
  const { t, i18n } = useTranslation();
  const hub = useStoreValue(hubStore);
  const local = useStoreValue(localErrorsStore);
  const [rows, setRows] = useState<ErrorLogRow[] | null>(null);
  const [failed, setFailed] = useState<false | 'away' | 'admins'>(false);
  const [busy, setBusy] = useState(false);
  // The log's heading takes focus once it is read: the button goes quiet meanwhile, so focus would
  // otherwise fall to the page.
  const heading = useRef<HTMLHeadingElement>(null);

  async function load(): Promise<void> {
    const from = document.activeElement;
    setBusy(true);
    try {
      if (!hub.client) throw new Error('no hub');
      setRows(await hub.client.errorLog(200));
      setFailed(false);
    } catch (error) {
      // Only admins read the whole house's log; anyone else sees this browser's own.
      setFailed(error instanceof HubClientError && error.status === 403 ? 'admins' : 'away');
      setRows(
        local.map((e, i) => ({
          id: -i,
          at: e.at,
          source: 'web' as const,
          level: 'error' as const,
          kind: e.kind,
          message: e.message,
          ...(e.detail ? { detail: e.detail } : {}),
        })),
      );
    } finally {
      setBusy(false);
      // Only if focus is still on the button or fell to the page: never away from where the person
      // went meanwhile.
      requestAnimationFrame(() => {
        const now = document.activeElement;
        if (now === from || !now || now === document.body || now.tagName === 'MAIN')
          heading.current?.focus();
      });
    }
  }

  const when = (at: string): string => {
    const d = new Date(at);
    return Number.isNaN(d.getTime())
      ? at
      : d.toLocaleString(i18n.language, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          second: '2-digit',
        });
  };
  const line = (r: ErrorLogRow): string =>
    [r.at, r.source, r.kind, r.message, r.who ?? '', r.detail ? JSON.stringify(r.detail) : '']
      .filter(Boolean)
      .join(' | ');

  return (
    <div className="flex flex-col gap-3">
      <p className="text-caption text-muted-foreground">{t('settings.errorLogIntro')}</p>
      <div className="flex flex-wrap gap-2">
        <Button tone="secondary" disabled={busy} onClick={() => void load()}>
          {rows ? t('settings.errorLogRefresh') : t('settings.errorLogShow')}
        </Button>
        {rows?.length ? (
          <Button
            tone="ghost"
            onClick={() =>
              void navigator.clipboard
                ?.writeText(rows.map(line).join('\n'))
                .then(() => toast(t('settings.errorLogCopied')))
                .catch(() => undefined)
            }
          >
            {t('settings.errorLogCopy')}
          </Button>
        ) : null}
      </div>
      {failed ? (
        <p className="text-caption text-muted-foreground">
          {t(failed === 'admins' ? 'settings.errorLogOwn' : 'settings.errorLogFailed')}
        </p>
      ) : null}
      {rows ? (
        <h3 ref={heading} tabIndex={-1} className="text-body font-medium outline-none">
          {rows.length
            ? t('settings.errorLogCount', { count: rows.length })
            : t('settings.errorLogEmpty')}
        </h3>
      ) : null}
      {rows?.length ? (
        <ul className="flex max-h-96 flex-col divide-y divide-border overflow-y-auto rounded-md border border-border">
          {rows.map((r) => (
            <li key={r.id} className="flex flex-col gap-0.5 px-3 py-2">
              <span className="text-caption text-muted-foreground">
                {[
                  when(r.at),
                  r.source === 'hub'
                    ? t('settings.errorLogFromHub')
                    : t('settings.errorLogFromWeb'),
                  r.kind,
                  r.who,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
              <span className="text-body">{r.message}</span>
              {r.detail && Object.keys(r.detail).length ? (
                <span className="break-all font-mono text-caption text-muted-foreground">
                  {Object.entries(r.detail)
                    .filter(([k, v]) => v !== undefined && v !== null && k !== 'agent')
                    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
                    .join(' · ')}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
