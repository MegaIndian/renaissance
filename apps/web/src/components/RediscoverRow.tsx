import { rediscoverMix } from '@renaissance/core';
import type { RediscoverPick } from '@renaissance/core';
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { notNow, pickTitle, playPick, queuePick, useRediscover } from '../lib/rediscover';
import { AlbumCard, ArtistCard, TrackCard } from './Cards';
import { focusRing } from './focus';
import { Icon } from './Icon';
import type { IconName } from './Icon';
import { Row, RowItem } from './Row';

/** A month and year in the language, Latin digits (AGENTS.md "Strings"): "March 2025". */
export function monthYear(iso: string, language: string): string {
  return new Intl.DateTimeFormat(`${language === 'gu' ? 'gu' : 'en'}-u-nu-latn`, {
    month: 'long',
    year: 'numeric',
  }).format(new Date(iso));
}

/** Why a pick is here, for advanced mode: "Favourite · 42 plays · last played March 2025". */
export function reasonOf(pick: RediscoverPick, t: TFunction, language: string): string {
  return [
    pick.favorite ? t('rediscover.favorite') : '',
    pick.plays ? t('rediscover.plays', { count: pick.plays }) : '',
    t('rediscover.lastPlayed', { date: monthYear(pick.lastPlayed, language) }),
  ]
    .filter(Boolean)
    .join(' · ');
}

function SmallAction({
  icon,
  label,
  onClick,
  children,
}: {
  icon: IconName;
  label: string;
  onClick: () => void;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={`inline-flex min-h-6 min-w-6 items-center justify-center gap-1 rounded-sm px-1 text-caption text-muted-foreground hover:text-foreground ${focusRing}`}
    >
      <Icon name={icon} className="size-4" />
      {children}
    </button>
  );
}

/**
 * One pick as a card with its actions under it: play (a song's card plays it), add to the queue,
 * and "Not now". Advanced mode adds why it is here.
 */
export function RediscoverCard({ pick, advanced }: { pick: RediscoverPick; advanced: boolean }) {
  const { t, i18n } = useTranslation();
  const title = pickTitle(pick, t);
  return (
    <div className="flex flex-col gap-1">
      {pick.kind === 'track' ? (
        <TrackCard track={pick.item} onPlay={() => playPick(pick, t)} />
      ) : pick.kind === 'album' ? (
        <AlbumCard album={pick.item} />
      ) : (
        <ArtistCard artist={pick.item} />
      )}
      {advanced ? (
        <p className="line-clamp-2 px-2 text-caption text-muted-foreground">
          {reasonOf(pick, t, i18n.language)}
        </p>
      ) : null}
      <div className="flex items-center gap-1 px-1">
        {pick.kind !== 'track' ? (
          <SmallAction
            icon="play"
            label={t('rediscover.play', { title })}
            onClick={() => playPick(pick, t)}
          />
        ) : null}
        <SmallAction
          icon="queue"
          label={t('rediscover.queue', { title })}
          onClick={() => queuePick(pick, t)}
        />
        <SmallAction
          icon="close"
          label={t('rediscover.notNowItem', { title })}
          onClick={() => notNow(pick, t)}
        >
          {t('rediscover.notNow')}
        </SmallAction>
      </div>
    </div>
  );
}

export interface RediscoverRowProps {
  /** Passed in rather than read here, so this chunk shares no settings code with the shell's. */
  mode: 'simple' | 'advanced';
  /** What shows instead while there is nothing to rediscover (simple mode keeps its third row). */
  fallback?: ReactNode;
}

/**
 * The Rediscover row on Home (F45): up to twelve songs, albums and artists taken in turn, each with
 * play, queue and "Not now", and "See all" to the page. Simple mode shows it only when it has
 * something, in the place of "Made for you" (the `fallback`); advanced mode always shows it and says
 * why each item is there. Its own chunk with the `rediscover` strings; Home's code only names it.
 */
export function RediscoverRow({ mode, fallback = null }: RediscoverRowProps) {
  const { t } = useTranslation();
  const { status, result } = useRediscover();
  const picks = useMemo(() => rediscoverMix(result), [result]);
  const advanced = mode === 'advanced';
  if (!picks.length && (!advanced || status === 'loading')) return fallback;
  return (
    <Row
      title={t('rediscover.title')}
      to="/rediscover"
      toLabel={t('rediscover.seeAll')}
      empty={t('rediscover.empty')}
      count={picks.length}
    >
      {picks.map((pick) => (
        <RowItem key={`${pick.kind}:${pick.item.id}`}>
          <RediscoverCard pick={pick} advanced={advanced} />
        </RowItem>
      ))}
    </Row>
  );
}
