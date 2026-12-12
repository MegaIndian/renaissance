import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { addToQueue, playNow } from '../lib/actions';
import { useMode } from '../lib/mode';
import { useSession } from '../lib/queries';
import { REDISCOVER_SOURCE, notNow, showHidden, useRediscover } from '../lib/rediscover';
import { usePlayer } from '../lib/usePlayer';
import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import { RediscoverCard, monthYear, reasonOf } from '../components/RediscoverRow';
import { Row, RowItem } from '../components/Row';
import { SignedOut } from '../components/SignedOut';
import { TrackRow } from '../components/TrackRow';

/** At most this many songs on the page; albums and artists are rows that scroll. */
const SONGS = 50;

/**
 * Rediscover (F45): every song, album and artist the user loved or played a lot and has not heard for
 * about a year, best first. Play all or queue all the songs, play or queue any one item, or hide it
 * for a while ("Not now"); hidden items can be shown again. Advanced mode says why each item is here
 * and how far back this device's own history goes.
 */
export function Rediscover() {
  const { t, i18n } = useTranslation();
  const session = useSession();
  const mode = useMode();
  const advanced = mode === 'advanced';
  const { status, result } = useRediscover();
  const player = usePlayer();
  const songs = useMemo(() => result.tracks.slice(0, SONGS), [result.tracks]);
  const tracks = useMemo(() => songs.map((p) => p.item), [songs]);

  if (session.status === 'signedOut') return <SignedOut title={t('rediscover.title')} />;

  const currentId = player.queue.items[player.queue.index]?.id;
  const paused = player.status !== 'playing' && player.status !== 'loading';
  const nothing = !songs.length && !result.albums.length && !result.artists.length;

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-heading font-semibold">{t('rediscover.title')}</h1>
        <p className="text-body text-muted-foreground">{t('rediscover.intro')}</p>
        {advanced ? (
          <p className="text-caption text-muted-foreground">
            {t('rediscover.about')}
            {result.logSince
              ? ` ${t('rediscover.logSince', { date: monthYear(result.logSince, i18n.language) })}`
              : ''}
          </p>
        ) : null}
      </div>

      {songs.length ? (
        <div className="flex flex-wrap gap-2">
          <Button tone="primary" onClick={() => playNow(tracks, 0, REDISCOVER_SOURCE)}>
            <Icon name="play" className="size-4" />
            {t('rediscover.playAll')}
          </Button>
          <Button tone="secondary" onClick={() => addToQueue(tracks, t, REDISCOVER_SOURCE)}>
            <Icon name="queue" className="size-4" />
            {t('rediscover.queueAll')}
          </Button>
        </div>
      ) : null}

      {status === 'ready' && nothing ? (
        <EmptyState title={t('rediscover.empty')} description={t('rediscover.emptyBody')} />
      ) : null}

      {songs.length ? (
        <section className="flex flex-col gap-2" aria-label={t('rediscover.songs')}>
          <h2 className="text-title font-semibold">{t('rediscover.songs')}</h2>
          <div className="flex flex-col">
            {songs.map((pick, i) => (
              <TrackRow
                key={pick.item.id}
                track={pick.item}
                index={i}
                playing={pick.item.id === currentId}
                paused={paused}
                onPlay={() => playNow(tracks, i, REDISCOVER_SOURCE)}
                {...(advanced
                  ? {
                      subtitle: `${pick.item.artistName || t('library.unknownArtist')} · ${reasonOf(pick, t, i18n.language)}`,
                    }
                  : {})}
                menuExtra={[
                  {
                    key: 'notNow',
                    label: t('rediscover.notNow'),
                    icon: 'close',
                    onSelect: () => notNow(pick, t),
                  },
                ]}
              />
            ))}
          </div>
        </section>
      ) : null}

      {result.albums.length ? (
        <Row title={t('rediscover.albums')} empty="" count={result.albums.length}>
          {result.albums.map((pick) => (
            <RowItem key={pick.item.id}>
              <RediscoverCard pick={pick} advanced={advanced} />
            </RowItem>
          ))}
        </Row>
      ) : null}

      {result.artists.length ? (
        <Row title={t('rediscover.artists')} empty="" count={result.artists.length}>
          {result.artists.map((pick) => (
            <RowItem key={pick.item.id}>
              <RediscoverCard pick={pick} advanced={advanced} />
            </RowItem>
          ))}
        </Row>
      ) : null}

      {result.hidden ? (
        <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
          <span>{t('rediscover.hiddenCount', { count: result.hidden })}</span>
          <Button tone="ghost" onClick={() => showHidden(t)}>
            {t('rediscover.showHidden')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
