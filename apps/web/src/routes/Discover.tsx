import { DISCOVER_VIBE_IDS } from '@renaissance/core';
import type { CatalogueSong, DiscoverPick, DiscoverRelease, Track } from '@renaissance/core';
import type { TFunction } from 'i18next';
import { Suspense, lazy, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '../components/Button';
import { Chip } from '../components/Chip';
import { CatalogueListItem } from '../components/CatalogueListItem';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import {
  discoverStore,
  hideDiscoverSong,
  loadDiscover,
  loadMoodDiscover,
  moodDiscoverStore,
  setDiscoverVibe,
  surpriseVibe,
} from '../lib/discover';
import { moodStore } from '../lib/mood';
import { playNow } from '../lib/actions';
import {
  addsStore,
  findLibraryTrack,
  hubStore,
  requestForRow,
  requestTrack,
  requestsStore,
} from '../lib/hub';
import { libraryStore } from '../lib/library';
import { unlockAudio } from '../lib/player';
import { playSample } from '../lib/preview';
import { withStrings } from '../lib/i18n';
import { useStoreValue } from '../lib/useStore';
import { dealDeck } from '../lib/deck';
import type { DeckCard } from '../lib/deck';

/** The swipe deck loads when it is first opened, not with the tab. */
const DiscoverDeck = lazy(() =>
  withStrings(() => import('../components/DiscoverDeck'), ['discover'])().then((m) => ({
    default: m.DiscoverDeck,
  })),
);

/**
 * Discover (F88): songs not in the library, one list, never grouped by artist. Songs like the ones
 * played and kept most, each saying which; new releases; the chart. Every song previews with a tap
 * and adds with one more, like a search row; "Not for me" hides that song for good. The vibe row
 * turns the whole tab to another kind of music (rap to EDM) and back.
 */
export function Discover() {
  const { t, i18n } = useTranslation();
  const hub = useStoreValue(hubStore);
  const { status, data, vibe } = useStoreValue(discoverStore);
  const requests = useStoreValue(requestsStore);
  // Re-render as songs arrive, so Play Discover counts them.
  const library = useStoreValue(libraryStore);
  // The mood row asks once the library is in, not once per page of the first sync.
  const libraryLoaded =
    library.ready && library.sync.status !== 'loading' && library.sync.status !== 'syncing';
  const mood = useStoreValue(moodStore);
  const adds = useStoreValue(addsStore);
  // The deck's cards, dealt when it opens and kept for the vibe it opened on: another vibe closes it.
  const [deck, setDeck] = useState<{ vibe: string; cards: DeckCard[] } | null>(null);
  const deckOpen = deck !== null && deck.vibe === (vibe ?? '');
  const moodPicksState = useStoreValue(moodDiscoverStore);
  useEffect(() => {
    if (hub.client && discoverStore.get().status === 'idle') void loadDiscover();
  }, [hub.client]);
  // The mood row follows the session: asked again when its seed songs change. It is hidden while a
  // vibe is on, so it is not asked for then.
  useEffect(() => {
    if (hub.client && !vibe) void loadMoodDiscover();
  }, [hub.client, mood.session, libraryLoaded, vibe]);

  if (!hub.client) {
    return (
      <Page>
        <EmptyState title={t('discover.noHub')} />
      </Page>
    );
  }
  const fresh = (s: CatalogueSong) => !findLibraryTrack(s.title, s.artist);
  // The session's mood row would pull back to what was just playing: it steps aside for a vibe.
  const moodPicks = vibe ? [] : moodPicksState.picks.filter((p) => fresh(p.song)).slice(0, 12);
  const moodIds = new Set(moodPicks.map((p) => p.song.id));
  // A song in the mood row is not shown again below it.
  const picks = (data?.songs ?? []).filter((p) => fresh(p.song) && !moodIds.has(p.song.id));
  const releases = (data?.releases ?? []).filter((r) => fresh(r.song));
  const chart = (data?.chart ?? []).filter(fresh);
  // Every song on the page in order: a sample's next and previous move through all of them.
  const all = [
    ...moodPicks.map((p) => p.song),
    ...picks.map((p) => p.song),
    ...releases.map((r) => r.song),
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
  const because = (pick: DiscoverPick) =>
    pick.because.length
      ? t('discover.like', { names: listOf(pick.because.slice(0, 2), i18n.language) })
      : undefined;
  // The deck: every song on the page, in page order (`dealDeck` keeps those with a sample).
  const cards: DeckCard[] = [
    ...moodPicks.map((p) => ({ song: p.song, note: because(p), pick: p })),
    ...picks.map((p) => ({ song: p.song, note: because(p), pick: p })),
    ...releases.map((r) => ({ song: r.song, note: releaseNote(r, t, i18n.language) })),
    ...chart.map((song) => ({ song, note: t('discover.chart') })),
  ];
  const dealt = dealDeck(cards, adds, requests);
  function openDeck(): void {
    // The first sample starts inside the tap: iPhone Safari refuses sound started after a load.
    const first = dealt[0];
    if (first) void playSample(first.song, [first.song]);
    setDeck({ vibe: vibe ?? '', cards: dealt });
  }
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
      <div
        role="group"
        aria-label={t('discover.vibe.label')}
        className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0"
      >
        <Chip nowrap on={!vibe} onClick={() => void setDiscoverVibe(null)}>
          {t('discover.vibe.yours')}
        </Chip>
        <Chip nowrap on={false} onClick={() => void surpriseVibe()}>
          <Icon name="shuffle" className="mr-1 size-3" />
          {t('discover.vibe.surprise')}
        </Chip>
        {DISCOVER_VIBE_IDS.map((v) => (
          <Chip nowrap key={v} on={vibe === v} onClick={() => void setDiscoverVibe(v)}>
            {t(`discover.vibe.${v}`)}
          </Chip>
        ))}
      </div>
      <p className="text-caption text-muted-foreground">
        {vibe
          ? t('discover.vibe.intro', { vibe: t(`discover.vibe.${vibe}`) })
          : seeds.length
            ? t('discover.basedOn', { names: listOf(seeds.slice(0, 4), i18n.language) })
            : t('discover.intro')}
      </p>
      {data && all.length && !deckOpen ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button tone="primary" onClick={playDiscover}>
            <Icon name="play" className="size-4" />
            <span>{ready.length ? t('discover.playAll') : t('discover.playSamples')}</span>
          </Button>
          {dealt.length ? (
            <Button tone="secondary" onClick={openDeck}>
              {t('discover.deck.open')}
            </Button>
          ) : null}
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
      {status === 'loading' && (!data || data.vibe !== (vibe ?? undefined)) ? (
        <div
          role="progressbar"
          aria-label={t('discover.loading')}
          className="h-1 w-full overflow-hidden rounded-pill bg-muted"
        >
          <div className="h-full w-1/3 animate-pulse rounded-pill bg-info" />
        </div>
      ) : null}
      {status === 'failed' && !data ? <EmptyState title={t('discover.failed')} /> : null}
      {deck && deckOpen ? (
        <Suspense
          fallback={
            <div
              role="progressbar"
              aria-label={t('discover.loading')}
              className="h-1 w-full rounded-pill bg-muted"
            />
          }
        >
          <DiscoverDeck cards={deck.cards} onClose={() => setDeck(null)} />
        </Suspense>
      ) : null}
      {!deckOpen && moodPicks.length ? (
        <Section title={t('discover.forMood')}>
          <p className="text-caption text-muted-foreground">{t('discover.forMoodIntro')}</p>
          <List>
            {moodPicks.map((pick, i) => (
              <PickRow key={pick.song.id} pick={pick} position={i} list={all} />
            ))}
          </List>
        </Section>
      ) : null}
      {data && !deckOpen ? (
        <>
          {picks.length ? (
            <Section
              title={
                vibe
                  ? t('discover.vibe.songs', { vibe: t(`discover.vibe.${vibe}`) })
                  : t('discover.songs')
              }
            >
              <List>
                {picks.map((pick, i) => (
                  <PickRow key={pick.song.id} pick={pick} position={i} list={all} />
                ))}
              </List>
            </Section>
          ) : null}
          {releases.length ? (
            <Section title={t('discover.releases')}>
              <List>
                {releases.map((release, i) => (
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
          {!picks.length && !releases.length && !chart.length ? (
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

/** A song like yours: the row says which of your songs it is like ("Because you play X and Y"), and Not for me hides it. */
function PickRow({
  pick,
  position,
  list,
}: {
  pick: DiscoverPick;
  position: number;
  list: readonly CatalogueSong[];
}) {
  const { t, i18n } = useTranslation();
  return (
    <CatalogueListItem
      row={{ kind: 'song', item: pick.song }}
      position={position}
      {...(pick.because.length
        ? { note: t('discover.like', { names: listOf(pick.because.slice(0, 2), i18n.language) }) }
        : {})}
      list={list}
      trailing={
        <Button
          tone="ghost"
          className="shrink-0"
          aria-label={t('discover.hideLabel', { name: pick.song.title })}
          onClick={() => void hideDiscoverSong(pick, t)}
        >
          {t('discover.hide')}
        </Button>
      }
    />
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
