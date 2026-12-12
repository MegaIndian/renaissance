import { listenBrainzUserUrl } from '@renaissance/core/listenbrainz-mix';
import type { LbMix } from '@renaissance/core/listenbrainz-mix';
import { HubClientError, sortItems } from '@renaissance/core';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { playNow } from '../lib/actions';
import { hubStore } from '../lib/hub';
import { missingRow, useListenBrainzMix, useMixTracks } from '../lib/listenbrainz-mix';
import { useSession } from '../lib/queries';
import { usePageTitle } from '../lib/title';
import { useStoreSlice } from '../lib/useStore';
import { Button, LinkButton } from '../components/Button';
import { CatalogueListItem } from '../components/CatalogueListItem';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import { SignedOut } from '../components/SignedOut';
import { focusRing } from '../components/focus';
import { TrackList } from './Library';

const link = `rounded-sm text-foreground underline underline-offset-2 ${focusRing}`;

/**
 * "From ListenBrainz" (F49): the profile's ListenBrainz recommendations, Weekly Jams and Weekly
 * Exploration. Songs in the library play (Play, Shuffle, any row); the rest are listed apart, each
 * with Request through the same path as search. A short note says where the picks came from and
 * links to them on ListenBrainz. Strings: `listenbrainz`, plus `search` for the request rows.
 */
export function ListenBrainz() {
  const { t } = useTranslation();
  usePageTitle(t('listenbrainz.title'));
  const session = useSession();
  const hub = useStoreSlice(hubStore, (h) => h.status);
  const query = useListenBrainzMix();
  const title = t('listenbrainz.title');

  if (session.status === 'signedOut') return <SignedOut title={title} />;

  let body: React.ReactNode;
  // No hub (none set up, away, or refusing this sign-in): the mix cannot come at all.
  if (hub !== 'ready') {
    body = <EmptyState title={t('listenbrainz.hubAway')} />;
  } else if (query.isError) {
    body = (
      <EmptyState
        title={t(
          query.error instanceof HubClientError && query.error.code === 'library_unreachable'
            ? 'listenbrainz.failedServer'
            : 'listenbrainz.failed',
        )}
        action={
          <Button tone="secondary" className="shrink-0" onClick={() => void query.refetch()}>
            {t('listenbrainz.retry')}
          </Button>
        }
      />
    );
  } else if (!query.data) {
    body = <p className="text-body text-muted-foreground">{t('listenbrainz.loading')}</p>;
  } else if (query.data.status !== 'ready') {
    const reconnect = query.data.status === 'reconnect';
    body = (
      <EmptyState
        title={t(reconnect ? 'listenbrainz.reconnect' : 'listenbrainz.notConnected')}
        description={t(reconnect ? 'listenbrainz.reconnectBody' : 'listenbrainz.notConnectedBody')}
        action={
          <LinkButton to="/settings" tone="primary" className="shrink-0">
            {t('listenbrainz.openSettings')}
          </LinkButton>
        }
      />
    );
  } else {
    return <Mix mix={query.data.mix} />;
  }
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <h1 className="text-heading font-semibold">{title}</h1>
      {body}
    </div>
  );
}

function Mix({ mix }: { mix: LbMix }) {
  const { t } = useTranslation();
  const tracks = useMixTracks(mix.inLibrary);
  const missing = useMemo(() => mix.missing.map(missingRow), [mix.missing]);
  const empty = tracks.length === 0 && missing.length === 0;
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-heading font-semibold">{t('listenbrainz.title')}</h1>
          {tracks.length ? (
            <>
              <Button tone="primary" className="min-h-6 py-1" onClick={() => playNow(tracks, 0)}>
                <Icon name="play" className="size-3.5" />
                {t('listenbrainz.play')}
              </Button>
              <Button
                tone="secondary"
                className="min-h-6 py-1"
                onClick={() => playNow(sortItems(tracks, 'random', 'asc', Date.now()), 0)}
              >
                <Icon name="shuffle" className="size-3.5" />
                {t('listenbrainz.shuffle')}
              </Button>
            </>
          ) : null}
        </div>
        <p className="text-caption text-muted-foreground">
          {t('listenbrainz.note', { user: mix.user })}{' '}
          <a href={listenBrainzUserUrl(mix.user)} target="_blank" rel="noreferrer" className={link}>
            {t('listenbrainz.noteLink')}
          </a>
          {mix.playlists.map((playlist) => (
            <span key={playlist.url}>
              {' · '}
              <a href={playlist.url} target="_blank" rel="noreferrer" className={link}>
                {t(`listenbrainz.source.${playlist.source}`)}
              </a>
            </span>
          ))}
        </p>
      </div>
      {empty ? (
        <EmptyState title={t('listenbrainz.empty')} description={t('listenbrainz.emptyBody')} />
      ) : (
        <>
          <section className="flex flex-col gap-2" aria-label={t('listenbrainz.inLibrary')}>
            <h2 className="text-heading font-semibold">{t('listenbrainz.inLibrary')}</h2>
            {tracks.length ? (
              <TrackList tracks={tracks} />
            ) : (
              <EmptyState title={t('listenbrainz.nothingMatched')} quiet />
            )}
          </section>
          {missing.length ? (
            <section className="flex flex-col gap-2" aria-label={t('listenbrainz.missing')}>
              <h2 className="text-heading font-semibold">{t('listenbrainz.missing')}</h2>
              <p className="text-caption text-muted-foreground">{t('listenbrainz.missingBody')}</p>
              <ul className="flex flex-col divide-y divide-border rounded-md border border-border bg-card">
                {missing.map((row, i) => (
                  <CatalogueListItem key={row.item.id} row={row} position={i} />
                ))}
              </ul>
            </section>
          ) : null}
        </>
      )}
    </div>
  );
}
