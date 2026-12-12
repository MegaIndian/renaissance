import { wordsForNewForYou, wordsForTimeMix } from '@renaissance/core';
import type { NewForYou, TimeMix } from '@renaissance/core';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { playNow } from '../lib/actions';
import { DAILY_MIX_SOURCE, playMix } from '../lib/daily-mixes';
import { colorIndex } from './Artwork';
import { focusRing } from './focus';
import { Icon } from './Icon';

/** The time-of-day mix's words in the current language (templates; recorded answers when given). */
export function useTimeMixWords(mix: TimeMix) {
  const { t, i18n } = useTranslation();
  return wordsForTimeMix(mix, t, i18n.language);
}

export function useNewForYouWords(mix: NewForYou) {
  const { t, i18n } = useTranslation();
  return wordsForNewForYou(mix, t, i18n.language);
}

/** A mix card in the daily mixes' row: a coloured tile with the name, a line under it, and Play. */
function MixTile({
  to,
  name,
  line,
  description,
  onPlay,
}: {
  to: string;
  name: string;
  line: string;
  description?: string | undefined;
  onPlay?: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-1">
      <Link
        to={to}
        className={`group flex w-full flex-col gap-2 rounded-md border border-border bg-card p-2 text-left hover:bg-muted/40 ${focusRing}`}
      >
        <span
          className="flex aspect-square items-end rounded-sm p-3"
          style={{ background: `var(--chart-${(colorIndex(name) % 6) + 1})` }}
        >
          <span className="line-clamp-3 text-title font-semibold text-chart-ink">{name}</span>
        </span>
        <span className="truncate text-caption text-muted-foreground">{line}</span>
      </Link>
      {description ? (
        <p className="line-clamp-2 px-2 text-caption text-muted-foreground">{description}</p>
      ) : null}
      {onPlay ? (
        <div className="flex items-center gap-1 px-1">
          <button
            type="button"
            aria-label={t('dailyMixes.playMix', { name })}
            title={t('dailyMixes.playMix', { name })}
            onClick={onPlay}
            className={`inline-flex min-h-6 min-w-6 items-center justify-center gap-1 rounded-sm px-1 text-caption text-muted-foreground hover:text-foreground ${focusRing}`}
          >
            <Icon name="play" className="size-4" />
            {t('dailyMixes.play')}
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** The mix for this part of the day (F78): first in the row, and it changes with the day. */
export function TimeMixCard({ mix, advanced }: { mix: TimeMix; advanced: boolean }) {
  const { t } = useTranslation();
  const words = useTimeMixWords(mix);
  return (
    <MixTile
      to={`/mix/${mix.id}`}
      name={words.name}
      line={t('dailyMixes.songsCount', { count: mix.tracks.length })}
      description={advanced ? words.description : undefined}
      onPlay={() => playMix(mix)}
    />
  );
}

/** This week's New for you (F78): Play plays its library songs; the page has the ones to add. */
export function NewForYouCard({ mix, advanced }: { mix: NewForYou; advanced: boolean }) {
  const { t } = useTranslation();
  const words = useNewForYouWords(mix);
  return (
    <MixTile
      to="/mix/new"
      name={words.name}
      line={[
        mix.library.length ? t('dailyMixes.songsCount', { count: mix.library.length }) : null,
        mix.catalogue.length
          ? t('dailyMixes.newForYou.notInLibrary', { count: mix.catalogue.length })
          : null,
      ]
        .filter(Boolean)
        .join(' · ')}
      description={advanced ? words.description : undefined}
      onPlay={mix.library.length ? () => playNow(mix.library, 0, DAILY_MIX_SOURCE) : undefined}
    />
  );
}
