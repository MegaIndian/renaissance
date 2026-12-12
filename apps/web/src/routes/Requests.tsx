import type { MusicRequest, RequestProgress, RequestStep } from '@renaissance/core';
import {
  canCancelRequest,
  canRetryRequest,
  ownsTrack,
  requestFailure,
  requestPercent,
  visibleProgress,
} from '@renaissance/core';
import type { TFunction } from 'i18next';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Artwork, colorIndex } from '../components/Artwork';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import { SegmentedControl } from '../components/SegmentedControl';
import { StatusPill } from '../components/StatusPill';
import {
  askedBy,
  followHouse,
  houseStore,
  loadMe,
  meStore,
  putHouseRequest,
  saveScope,
  savedScope,
} from '../lib/house-requests';
import type { RequestScope } from '../lib/house-requests';
import {
  cancelRequest,
  hubStore,
  playRequest,
  requestList,
  requestTrack,
  requestsStore,
  retryRequest,
} from '../lib/hub';
import { libraryStore, refreshLibrary } from '../lib/library';
import { swallow } from '../lib/log';
import { useCollectionIndex } from '../lib/useCollectionIndex';
import { effectiveMode, settingsStore } from '../lib/settings';
import { toast } from '../lib/toast';
import { useStoreSlice, useStoreValue } from '../lib/useStore';

/**
 * Every song and album this profile asked the hub for, newest first, with where each one is (F61 to
 * F63): a status pill per row, progress in words while it downloads, a plain sentence when it
 * failed, Try again on a failed or cancelled one. An admin in advanced mode can switch to the whole
 * house and sees who asked; the hub decides from the token whether that list is theirs to read.
 * The hub's own step log for a request sits behind a collapsed "What happened", advanced mode only.
 * Simple mode shows bigger rows and no switch.
 */
export function Requests() {
  const { t } = useTranslation();
  const hub = useStoreValue(hubStore);
  const me = useStoreValue(meStore);
  const simple = effectiveMode(useStoreValue(settingsStore)) === 'simple';
  // The admin's last choice, per profile; the switch (and so the house) shows only for an admin.
  const [chosen, setChosen] = useState<{ userId: string | null; scope: RequestScope } | null>(null);
  const scope = chosen?.userId === hub.userId ? chosen.scope : savedScope(hub.userId);
  const setScope = (next: RequestScope): void => {
    setChosen({ userId: hub.userId, scope: next });
    saveScope(hub.userId, next);
  };
  const admin = me.client === hub.client && me.profile?.role === 'admin';
  const house = admin && !simple && scope === 'house';
  const mine = requestList(useStoreValue(requestsStore));
  const houseState = useStoreValue(houseStore);
  const list = house ? requestList(houseState.requests, { perPerson: true }) : mine;
  // Re-render when the library changes, so a Ready song finds its art and becomes playable.
  useStoreValue(libraryStore);

  useEffect(() => {
    if (hub.client && hub.status === 'ready') loadMe(hub.client);
  }, [hub.client, hub.status]);
  // In Whole house an admin hears when someone else's request turns Ready (F87).
  const userId = hub.userId;
  useEffect(() => {
    if (!house || !hub.client) return;
    return followHouse(hub.client, (request) => {
      if (askedBy(request, userId)) return;
      toast(
        t('requests.readyFor', {
          title: request.matched?.title ?? request.title,
          name: request.requestedByName,
        }),
      );
    });
  }, [house, hub.client, userId, t]);

  // A song that arrived while this tab was closed is not in the saved library yet: read it again.
  const missing = list.some((r) => r.status === 'ready' && r.kind === 'track' && !requestTrack(r));
  useEffect(() => {
    if (missing) void refreshLibrary().catch(swallow('library refresh on Requests'));
  }, [missing]);

  const canManage = (request: MusicRequest): boolean => admin || request.requestedBy === hub.userId;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-heading font-semibold">{t('nav.requests')}</h1>
        {admin && !simple ? (
          <SegmentedControl<RequestScope>
            label={t('requests.scope')}
            value={scope}
            options={[
              { value: 'mine', label: t('requests.mine') },
              { value: 'house', label: t('requests.house') },
            ]}
            onChange={setScope}
          />
        ) : null}
      </div>
      {house && houseState.status !== 'ready' ? (
        houseState.status === 'failed' ? (
          <EmptyState title={t('requests.houseFailed')} />
        ) : (
          <p className="text-caption text-muted-foreground" role="status">
            {t('requests.houseLoading')}
          </p>
        )
      ) : hub.status === 'unreachable' && list.length === 0 ? (
        <EmptyState title={t('requests.hubAway')} />
      ) : list.length === 0 ? (
        house ? (
          <EmptyState title={t('requests.houseEmpty')} />
        ) : (
          <EmptyState title={t('requests.empty')} description={t('requests.emptyBody')} />
        )
      ) : (
        <>
          <p className="text-caption text-muted-foreground">
            {t('requests.count', { count: list.length })}
          </p>
          <ul className="flex flex-col divide-y divide-border rounded-md border border-border bg-card">
            {list.map((request) => (
              <RequestRow
                key={request.id}
                request={request}
                simple={simple}
                showWho={house || request.requestedBy !== hub.userId}
                manage={canManage(request)}
                put={house ? putHouseRequest : undefined}
              />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** "42% downloaded · about a minute left" or "3 of 9 songs": the progress, in words. */
export function progressWords(progress: RequestProgress, t: TFunction): string {
  const parts = [
    progress.unit === 'songs'
      ? t('requests.progress.songs', { done: progress.done, total: progress.total })
      : t('requests.progress.percent', { percent: requestPercent(progress) }),
  ];
  if (progress.etaSeconds !== undefined) {
    const minutes = Math.round(progress.etaSeconds / 60);
    parts.push(
      minutes < 1
        ? t('requests.progress.etaSoon')
        : t('requests.progress.etaMinutes', { count: minutes }),
    );
  }
  return parts.join(' · ');
}

function RequestRow({
  request,
  simple,
  showWho,
  manage,
  put,
}: {
  request: MusicRequest;
  simple: boolean;
  /** Someone else asked (a watched request, or the whole house): say who. */
  showWho: boolean;
  /** The hub lets this profile cancel and retry it (the asker, or an admin). */
  manage: boolean;
  /** Where an action's answer goes; the caller's own list by default. */
  put: ((request: MusicRequest) => void) | undefined;
}) {
  const { t } = useTranslation();
  const track = requestTrack(request);
  const name = request.matched ?? { title: request.title, artist: request.artist };
  const ready = request.status === 'ready';
  // F86: a Ready song is filed in the collection of everyone who asked for it.
  const index = useCollectionIndex();
  const me = useStoreSlice(hubStore, (s) => s.userId);
  const asked = askedBy(request, me);
  const inCollection = asked && ready && !!track && !!index && ownsTrack(index, track);
  const progress = visibleProgress(request.status, request.progress);
  const words = progress ? progressWords(progress, t) : '';
  const play = (): void => {
    if (!playRequest(request, t)) toast(t('requests.notListed'));
  };
  const subtitle = [
    name.artist,
    showWho ? t('requests.askedBy', { name: request.requestedByName }) : '',
    inCollection ? t('requests.inCollection') : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const body = (
    <>
      <Artwork
        imageId={track?.imageId}
        label={name.title}
        index={colorIndex(request.id)}
        size="xs"
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium">{name.title}</span>
        <span className="truncate text-caption text-muted-foreground">{subtitle}</span>
      </span>
    </>
  );
  return (
    <li className={`flex flex-col gap-2 px-3 ${simple ? 'py-3' : 'py-2'}`}>
      <div className="flex items-center gap-3">
        {ready && request.kind === 'track' ? (
          <button
            type="button"
            onClick={play}
            aria-label={`${t('requests.play')}: ${name.title}`}
            className="flex min-w-0 flex-1 items-center gap-3 text-left"
          >
            {body}
            <Icon name="play" className="size-4 shrink-0 text-success" />
          </button>
        ) : (
          <span className="flex min-w-0 flex-1 items-center gap-3">{body}</span>
        )}
        <StatusPill status={request.status} />
        {manage && canCancelRequest(request.status) ? (
          <button
            type="button"
            onClick={() => void cancelRequest(request, t, put)}
            aria-label={`${t('requests.cancel')}: ${name.title}`}
            className="shrink-0 rounded-pill p-1 text-muted-foreground"
          >
            <Icon name="close" className="size-4" />
          </button>
        ) : null}
      </div>
      {progress && words ? (
        <div className="flex flex-col gap-1">
          <div
            role="progressbar"
            aria-label={`${t(`requests.status.${request.status}`)}: ${name.title}`}
            aria-valuenow={progress.done}
            aria-valuemin={0}
            aria-valuemax={progress.total}
            aria-valuetext={words}
            className="h-1 w-full overflow-hidden rounded-pill bg-muted"
          >
            <div
              className="h-full rounded-pill bg-info"
              style={{ width: `${requestPercent(progress)}%` }}
            />
          </div>
          <p className="text-caption text-muted-foreground">{words}</p>
        </div>
      ) : null}
      {request.status === 'failed' || (manage && canRetryRequest(request.status)) ? (
        // Under the title, so a long word for "Try again" never squeezes the song's name.
        <div className="flex items-center justify-between gap-3">
          <p className="min-w-0 text-caption text-danger">
            {request.status === 'failed'
              ? t(`requests.failure.${requestFailure(request.reason)}`)
              : ''}
          </p>
          {manage && canRetryRequest(request.status) ? (
            <button
              type="button"
              onClick={() => void retryRequest(request, t, put)}
              aria-label={`${t('requests.retry')}: ${name.title}`}
              className="shrink-0 rounded-pill border border-border px-3 py-1 text-caption"
            >
              {t('requests.retry')}
            </button>
          ) : null}
        </div>
      ) : null}
      {!simple && (request.status === 'failed' || request.steps.some((s) => s.detail)) ? (
        <WhatHappened request={request} />
      ) : null}
    </li>
  );
}

/**
 * The hub's own lines for this request (its steps, with the pipeline's detail), collapsed: advanced
 * mode only. They are the hub's English; in Gujarati a line says so.
 */
function WhatHappened({ request }: { request: MusicRequest }) {
  const { t, i18n } = useTranslation();
  const lines: RequestStep[] = request.steps.filter((s) => s.detail || s.reason);
  return (
    <details className="text-caption text-muted-foreground">
      <summary className="cursor-pointer">{t('requests.whatHappened')}</summary>
      {i18n.language === 'gu' ? <p className="mt-1">{t('requests.detailEnglish')}</p> : null}
      {request.reason ? (
        <p className="mt-1 font-mono">{t('requests.code', { reason: request.reason })}</p>
      ) : null}
      {lines.length === 0 ? (
        <p className="mt-1">{t('requests.noDetail')}</p>
      ) : (
        <ol className="mt-1 flex flex-col gap-1">
          {lines.map((step, index) => (
            <li key={`${step.at}-${index}`} className="flex gap-2">
              <time dateTime={step.at} className="shrink-0 font-mono">
                {new Date(step.at).toLocaleTimeString(i18n.language, {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </time>
              <span className="min-w-0 break-words">
                {t(`requests.status.${step.status}`)}
                {step.reason ? ` · ${step.reason}` : ''}
                {step.detail ? ` · ${step.detail}` : ''}
              </span>
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}
