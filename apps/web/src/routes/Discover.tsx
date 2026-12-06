import type { CatalogueSong, DiscoverArtist, DiscoverRelease, Track } from '@renaissance/core';
import type { TFunction } from 'i18next';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '../components/Button';
import { CatalogueListItem } from '../components/CatalogueListItem';
import { RemoteArt } from '../components/CatalogueRow';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import { discoverStore, hideDiscoverArtist, loadDiscover } from '../lib/discover';
import { playNow } from '../lib/actions';
import { findLibraryTrack, hubStore, requestForRow, requestTrack, requestsStore } from '../lib/hub';
import { libraryStore } from '../lib/library';
import { unlockAudio } from '../lib/player';
import { playSample } from '../lib/preview';
import { useStoreValue } from '../lib/useStore';

/**
 * Discover (F88): music not in the library. Artists like the ones played and kept most, with
 * their top songs; new releases from the library's artists; the chart. Every song previews with
 * a tap and adds with one more, like a search row.
 */
export function Discover() {
  const { t, i18n } = useTranslation();
  const hub = useStoreValue(hubStore);
  const { status, data } = useStoreValue(discoverStore);
  const requests = useStoreValue(requestsStore);
  // Re-render as songs arrive, so Play Discover counts them.
  useStoreValue(libraryStore);
  useEffect(() => {
    if (hub.client && discoverStore.get().status === 'idle') void loadDiscover();
  }, [hub.client]);

  if (!hub.client) {
    return (
      <Page>
        <EmptyState title={t('discover.noHub')} />
      </Page>
    );
  }
  const chart = (data?.chart ?? []).filter((s) => !findLibraryTrack(s.title, s.artist));
  // Every song on the page in order: a sample's next and previous move through all of them.
  const all = [
    ...(data?.similar ?? []).flatMap((a) => a.songs),
    ...(data?.releases ?? []).map((r) => r.song),
    ...chart,
  ];
  const seeds = data?.seeds ?? [];
  // The songs already on the server (fetched in the background or added): Play Discover plays them
  // in full, in page order.
  const ready = all
    .map((song) => {
      const request = requestForRow({ kind: 'song', item: song }, new Map(), requests);
      if (request?.status === 'ready') return requestTrack(request);
      return findLibraryTrack(song.title, song.artist);
    })
    .filter((t): t is Track => !!t)
    .filter((t, i, list) => list.findIndex((o) => o.id === t.id) === i);
  const fetching = all.filter((song) => {
    const request = requestForRow({ kind: 'song', item: song }, new Map(), requests);
    return (
      request &&
      request.status !== 'ready' &&
      request.status !== 'failed' &&
      request.status !== 'cancelled'
    );
  }).length;
  function playDiscover(): void {
    unlockAudio();
    if (ready.length) playNow(ready);
    else {
      const first = all.find((s) => s.preview);
      if (first) void playSample(first, all);
    }
  }
  return (
    <Page
      action={
        <Button
          tone="ghost"
          disabled={status === 'loading'}
          onClick={() => void loadDiscover(true)}
          aria-label={t('discover.refresh')}
        >
          <Icon name="refresh" className="size-4" />
          <span>{t('discover.refresh')}</span>
        </Button>
      }
    >
      <p className="text-caption text-muted-foreground">
        {seeds.length
          ? t('discover.basedOn', { names: listOf(seeds.slice(0, 4), i18n.language) })
          : t('discover.intro')}
      </p>
      {data && all.length ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button tone="primary" onClick={playDiscover}>
            <Icon name="play" className="size-4" />
            <span>{ready.length ? t('discover.playAll') : t('discover.playSamples')}</span>
          </Button>
          <span className="text-caption text-muted-foreground">
            {[
              ready.length ? t('discover.ready', { count: ready.length }) : '',
              fetching ? t('discover.fetching', { count: fetching }) : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </div>
      ) : null}
      {status === 'loading' && !data ? (
        <div
          role="progressbar"
          aria-label={t('discover.loading')}
          className="h-1 w-full overflow-hidden rounded-pill bg-muted"
        >
          <div className="h-full w-1/3 animate-pulse rounded-pill bg-info" />
        </div>
      ) : null}
      {status === 'failed' && !data ? <EmptyState title={t('discover.failed')} /> : null}
      {data ? (
        <>
          {data.similar.length ? (
            <Section title={t('discover.similar')}>
              <div className="flex flex-col gap-3">
                {data.similar.map((artist, i) => (
                  <ArtistCard key={artist.id} artist={artist} position={i} list={all} />
                ))}
              </div>
            </Section>
          ) : null}
          {data.releases.length ? (
            <Section title={t('discover.releases')}>
              <List>
                {data.releases.map((release, i) => (
                  <CatalogueListItem
                    key={release.song.id}
                    row={{ kind: 'song', item: release.song }}
                    position={i}
                    note={releaseNote(release, t, i18n.language)}
                    list={all}
                  />
                ))}
              </List>
            </Section>
          ) : null}
          {chart.length ? (
            <Section title={t('discover.chart')}>
              <List>
                {chart.map((song, i) => (
                  <CatalogueListItem
                    key={song.id}
                    row={{ kind: 'song', item: song }}
                    position={i}
                  />
                ))}
              </List>
            </Section>
          ) : null}
          {!data.similar.length && !data.releases.length && !chart.length ? (
            <EmptyState title={t('discover.nothing')} />
          ) : null}
        </>
      ) : null}
    </Page>
  );
}

function Page({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-heading font-semibold">{t('nav.discover')}</h1>
        {action}
      </div>
      {children}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2" aria-label={title}>
      <h2 className="text-body font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function List({ children }: { children: React.ReactNode }) {
  return (
    <ul className="flex flex-col divide-y divide-border rounded-md border border-border bg-card">
      {children}
    </ul>
  );
}

function ArtistCard({
  artist,
  position,
  list,
}: {
  artist: DiscoverArtist;
  position: number;
  list: readonly CatalogueSong[];
}) {
  const { t, i18n } = useTranslation();
  return (
    <article
      aria-label={artist.name}
      className="overflow-hidden rounded-md border border-border bg-card"
    >
      <header className="flex items-center gap-3 px-3 py-2">
        <RemoteArt src={artist.art} index={position} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-body font-semibold">{artist.name}</span>
          <span className="truncate text-caption text-muted-foreground">
            {t('discover.because', { names: listOf(artist.because, i18n.language) })}
          </span>
        </span>
        <Button
          tone="ghost"
          className="shrink-0"
          aria-label={t('discover.hideLabel', { name: artist.name })}
          onClick={() => void hideDiscoverArtist(artist, t)}
        >
          {t('discover.hide')}
        </Button>
      </header>
      <ul className="flex flex-col divide-y divide-border border-t border-border">
        {artist.songs.map((song, i) => (
          <CatalogueListItem
            key={song.id}
            row={{ kind: 'song', item: song }}
            position={i}
            list={list}
          />
        ))}
      </ul>
    </article>
  );
}

/** "Lil Tjay and A Boogie Wit da Hoodie", in the screen's language. */
function listOf(names: string[], language: string): string {
  try {
    return new Intl.ListFormat(language, { style: 'long', type: 'conjunction' }).format(names);
  } catch {
    return names.join(', ');
  }
}

/** "New single · 28 Nov". */
function releaseNote(release: DiscoverRelease, t: TFunction, language: string): string {
  const date = new Date(`${release.date}T12:00:00Z`);
  const day = Number.isNaN(date.getTime())
    ? release.date
    : date.toLocaleDateString(language, { month: 'short', day: 'numeric' });
  const kind = ['single', 'ep', 'album'].includes(release.type ?? '')
    ? t(`discover.type.${release.type}`)
    : t('discover.type.release');
  return t('discover.newRelease', { kind, date: day });
}
