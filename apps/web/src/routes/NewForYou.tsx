import type { CatalogueSong, DiscoverPick, NewForYou } from '@renaissance/core';
import { useTranslation } from 'react-i18next';

import { Button, LinkButton } from '../components/Button';
import { colorIndex } from '../components/Artwork';
import { CatalogueListItem } from '../components/CatalogueListItem';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import { useNewForYouWords } from '../components/MoreMixCards';
import { TrackRow } from '../components/TrackRow';
import { playNow } from '../lib/actions';
import { DAILY_MIX_SOURCE } from '../lib/daily-mixes';
import { hideDiscoverSong } from '../lib/discover';
import { useStrings } from '../lib/i18n';
import { useMode } from '../lib/mode';
import { useNewForYou } from '../lib/more-mixes';
import { usePageTitle } from '../lib/title';
import { usePlayer } from '../lib/usePlayer';

/** "7 December" in the language, Latin digits. */
function weekLabel(week: string, language: string): string {
  return new Intl.DateTimeFormat(`${language === 'gu' ? 'gu' : 'en'}-u-nu-latn`, {
    day: 'numeric',
    month: 'long',
  }).format(new Date(`${week}T12:00:00`));
}

function Page({ mix, drop }: { mix: NewForYou; drop: (songId: string) => void }) {
  const { t, i18n } = useTranslation();
  const words = useNewForYouWords(mix);
  usePageTitle(words.name);
  const advanced = useMode() === 'advanced';
  const player = usePlayer();
  const currentId = player.queue.items[player.queue.index]?.id;
  const paused = player.status !== 'playing' && player.status !== 'loading';
  const samples: CatalogueSong[] = mix.catalogue.map((p) => p.song);
  // Out of the week's list once the hub has kept the hide; a refused hide leaves it in.
  const hide = (pick: DiscoverPick) =>
    void hideDiscoverSong(pick, t).then((kept) => {
      if (kept) drop(pick.song.id);
    });
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end">
        <div
          aria-hidden
          className="flex aspect-square w-40 shrink-0 items-end rounded-sm p-3 sm:w-48"
          style={{ background: `var(--chart-${(colorIndex(words.name) % 6) + 1})` }}
        >
          <Icon name="mood" className="size-8 text-chart-ink" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <h1 className="text-display font-semibold tracking-tight">{words.name}</h1>
          <p className="text-body text-muted-foreground">{words.description}</p>
          <p className="text-caption text-muted-foreground">
            {[
              mix.library.length ? t('dailyMixes.songsCount', { count: mix.library.length }) : null,
              mix.catalogue.length
                ? t('dailyMixes.newForYou.notInLibrary', { count: mix.catalogue.length })
                : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {advanced ? (
            <p className="text-caption text-muted-foreground">
              {t('dailyMixes.newForYou.week', { date: weekLabel(mix.week, i18n.language) })}
            </p>
          ) : null}
          {mix.library.length ? (
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <Button tone="primary" onClick={() => playNow(mix.library, 0, DAILY_MIX_SOURCE)}>
                <Icon name="play" className="size-4" />
                {t('dailyMixes.play')}
              </Button>
            </div>
          ) : null}
        </div>
      </header>
      {mix.library.length ? (
        <section className="flex flex-col gap-2" aria-label={t('dailyMixes.newForYou.fromLibrary')}>
          <h2 className="text-body font-semibold">{t('dailyMixes.newForYou.fromLibrary')}</h2>
          <div role="list">
            {mix.library.map((track, i) => (
              <div role="listitem" key={track.id}>
                <TrackRow
                  track={track}
                  index={i}
                  playing={track.id === currentId}
                  paused={paused}
                  onPlay={() => playNow(mix.library, i, DAILY_MIX_SOURCE)}
                />
              </div>
            ))}
          </div>
        </section>
      ) : null}
      {mix.catalogue.length ? (
        <section className="flex flex-col gap-2" aria-label={t('dailyMixes.newForYou.toAdd')}>
          <h2 className="text-body font-semibold">{t('dailyMixes.newForYou.toAdd')}</h2>
          <ul className="flex flex-col divide-y divide-border rounded-md border border-border bg-card">
            {mix.catalogue.map((pick, i) => (
              <CatalogueListItem
                key={pick.song.id}
                row={{ kind: 'song', item: pick.song }}
                position={i}
                list={samples}
                trailing={
                  <Button
                    tone="ghost"
                    className="shrink-0"
                    aria-label={t('discover.hideLabel', { name: pick.song.title })}
                    onClick={() => hide(pick)}
                  >
                    {t('discover.hide')}
                  </Button>
                }
              />
            ))}
          </ul>
        </section>
      ) : null}
      {!mix.library.length && !mix.catalogue.length ? (
        <EmptyState
          title={t('dailyMixes.newForYou.empty')}
          description={t('dailyMixes.newForYou.emptyBody')}
        />
      ) : null}
    </div>
  );
}

/**
 * New for you (F78) at `/mix/new`: this week's songs from the library not played yet (Play), and
 * songs like the user's not in the library, each with its 30-second preview, Add (the same add and
 * request path as search and Discover) and Not for me. The same all week; a new list on Monday.
 */
export function NewForYouPage() {
  // Not for me speaks Discover's words and the rows to add some of search's; loaded with this page.
  useStrings(['discover', 'search']);
  const { t } = useTranslation();
  const { status, mix, drop } = useNewForYou();
  if (mix) return <Page mix={mix} drop={drop} />;
  if (status === 'loading') return null;
  return (
    <EmptyState
      title={t('dailyMixes.notFound')}
      description={t('dailyMixes.notFoundBody')}
      action={
        <LinkButton to="/" tone="secondary">
          {t('dailyMixes.backHome')}
        </LinkButton>
      }
    />
  );
}
