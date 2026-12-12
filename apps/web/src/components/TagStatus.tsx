import type { TagStatus as TagStatusValue } from '@renaissance/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { hubStore } from '../lib/hub';
import { useStoreValue } from '../lib/useStore';

/**
 * Settings, Song tags (admins, F77): how many songs have tags from the websites, how many the model
 * guessed, how many have none, and what the model fill-in last did (ADR 0018). Anyone else sees
 * nothing: the hub answers them 403.
 */
export function TagStatus() {
  const { t, i18n } = useTranslation();
  const hub = useStoreValue(hubStore);
  const [status, setStatus] = useState<TagStatusValue | null>(null);

  useEffect(() => {
    if (!hub.client) return;
    let live = true;
    hub.client
      .tagStatus()
      .then((s) => {
        if (live) setStatus(s);
      })
      // Members are answered 403 and see nothing; a hub that is away says nothing here either.
      .catch(() => {
        if (live) setStatus(null);
      });
    return () => {
      live = false;
    };
  }, [hub.client]);

  if (!status) return null;
  const when = (at: string): string => {
    const d = new Date(at);
    return Number.isNaN(d.getTime())
      ? at
      : d.toLocaleString(i18n.language, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        });
  };
  const last = status.lastRun;
  const lastLine =
    status.mode === 'off'
      ? null
      : !last
        ? t('settings.tagsNoRun')
        : last.outcome === 'ended'
          ? t('settings.tagsEnded', { ...last, when: when(last.at) })
          : last.outcome === 'submitted'
            ? t('settings.tagsSubmitted', { sent: last.sent, when: when(last.at) })
            : last.outcome === 'capped'
              ? t('settings.tagsCapped', { when: when(last.at) })
              : last.outcome === 'nothing'
                ? t('settings.tagsNothing', { when: when(last.at) })
                : t('settings.tagsFailed', { when: when(last.at) });
  const modeLine =
    status.mode === 'off'
      ? t('settings.tagsOff')
      : status.mode === 'recorded'
        ? t('settings.tagsRecorded')
        : t('settings.tagsLive');

  return (
    <div className="flex flex-col gap-1" data-testid="tag-status">
      <span className="text-label font-medium">{t('settings.tags')}</span>
      <p className="text-caption text-muted-foreground">
        {t('settings.tagsCounts', {
          website: status.website,
          guessed: status.guessed,
          untagged: status.untagged,
          total: status.total,
        })}
      </p>
      <p className="text-caption text-muted-foreground">
        {status.running ? `${modeLine} ${t('settings.tagsRunning')}` : modeLine}
      </p>
      {lastLine ? <p className="text-caption text-muted-foreground">{lastLine}</p> : null}
      {status.mode !== 'off' ? (
        <p className="text-caption text-muted-foreground">
          {[
            t('settings.tagsSpend', {
              spent: status.monthCostUsd.toFixed(2),
              cap: status.monthCapUsd.toFixed(2),
            }),
            ...(status.queued ? [t('settings.tagsQueued', { count: status.queued })] : []),
          ].join(' · ')}
        </p>
      ) : null}
    </div>
  );
}
