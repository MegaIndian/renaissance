import type { MusicRequest } from '@renaissance/core';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { Artwork, colorIndex } from '../components/Artwork';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import {
  cancelRequest,
  hubStore,
  playRequest,
  requestList,
  requestStatusText,
  requestTrack,
  requestsStore,
  retryRequest,
} from '../lib/hub';
import { libraryStore, refreshLibrary } from '../lib/library';
import { swallow } from '../lib/log';
import { toast } from '../lib/toast';
import { useStoreValue } from '../lib/useStore';

/** Every song and album this profile asked the hub for, newest first, with where each one is (F61 to F63). */
export function Requests() {
  const { t } = useTranslation();
  const hub = useStoreValue(hubStore);
  const list = requestList(useStoreValue(requestsStore));
  // Re-render when the library changes, so a Ready song finds its art and becomes playable.
  useStoreValue(libraryStore);
  // A song that arrived while this tab was closed is not in the saved library yet: read it again.
  const missing = list.some((r) => r.status === 'ready' && r.kind === 'track' && !requestTrack(r));
  useEffect(() => {
    if (missing) void refreshLibrary().catch(swallow('library refresh on Requests'));
  }, [missing]);
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-3">
      <h1 className="text-heading font-semibold">{t('nav.requests')}</h1>
      {hub.status === 'unreachable' && list.length === 0 ? (
        <EmptyState title={t('requests.hubAway')} />
      ) : list.length === 0 ? (
        <EmptyState title={t('requests.empty')} description={t('requests.emptyBody')} />
      ) : (
        <>
          <p className="text-caption text-muted-foreground">
            {t('requests.count', { count: list.length })}
          </p>
          <ul className="flex flex-col divide-y divide-border rounded-md border border-border bg-card">
            {list.map((request) => (
              <RequestRow key={request.id} request={request} />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

const ACTIVE = new Set(['requested', 'finding', 'downloading', 'importing']);

/** The import this profile asked from, else the first one that asked (F62). */
function importName(request: MusicRequest, userId: string | null): string | undefined {
  const imports = request.imports ?? [];
  return (imports.find((i) => i.profile === userId) ?? imports[0])?.name;
}

function RequestRow({ request }: { request: MusicRequest }) {
  const { t } = useTranslation();
  const fromImport = importName(request, useStoreValue(hubStore).userId);
  const track = requestTrack(request);
  const name = request.matched ?? { title: request.title, artist: request.artist };
  const active = ACTIVE.has(request.status);
  const status = requestStatusText(request, t);
  const ready = request.status === 'ready';
  const play = (): void => {
    if (!playRequest(request, t)) toast(t('requests.notListed'));
  };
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
        <span className="truncate text-caption text-muted-foreground">
          {[name.artist, status].filter(Boolean).join(' · ')}
        </span>
        {fromImport ? (
          <span className="truncate text-caption text-muted-foreground">
            {t('requests.fromImport', { name: fromImport })}
          </span>
        ) : null}
      </span>
    </>
  );
  return (
    <li className="flex items-center gap-3 px-3 py-2">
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
        <span className="flex min-w-0 flex-1 items-center gap-3">
          {body}
          {active ? (
            <span
              aria-hidden
              className="size-4 shrink-0 animate-pulse rounded-pill border-2 border-info"
            />
          ) : null}
        </span>
      )}
      {request.status === 'failed' ? (
        <button
          type="button"
          onClick={() => void retryRequest(request, t)}
          className="shrink-0 rounded-pill border border-border px-3 py-1 text-caption"
        >
          {t('requests.retry')}
        </button>
      ) : null}
      {request.status === 'requested' || request.status === 'finding' ? (
        <button
          type="button"
          onClick={() => void cancelRequest(request, t)}
          aria-label={`${t('requests.cancel')}: ${name.title}`}
          className="shrink-0 rounded-pill p-1 text-muted-foreground"
        >
          <Icon name="close" className="size-4" />
        </button>
      ) : null}
    </li>
  );
}
