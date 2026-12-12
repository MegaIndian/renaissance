import { wordsForDailyMix } from '@renaissance/core';
import type { DailyMix } from '@renaissance/core';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { playMix, useDailyMixes } from '../lib/daily-mixes';
import { useNewForYou, useTimeOfDayMix } from '../lib/more-mixes';
import { colorIndex } from './Artwork';
import { focusRing } from './focus';
import { Icon } from './Icon';
import { NewForYouCard, TimeMixCard } from './MoreMixCards';
import { Row, RowItem } from './Row';

/** A mix's name and description in the current language (templates; F78's wording when it exists). */
export function useMixWords(mix: DailyMix) {
  const { t, i18n } = useTranslation();
  return wordsForDailyMix(mix, t, i18n.language);
}

/**
 * One mix as a card: a coloured tile with its name (the mix page), its size, and a Play button
 * under it. Advanced mode adds the description and how many songs are new to the listener.
 */
export function DailyMixCard({ mix, advanced }: { mix: DailyMix; advanced: boolean }) {
  const { t } = useTranslation();
  const words = useMixWords(mix);
  return (
    <div className="flex flex-col gap-1">
      <Link
        to={`/mix/${encodeURIComponent(mix.id)}`}
        className={`group flex w-full flex-col gap-2 rounded-md border border-border bg-card p-2 text-left hover:bg-muted/40 ${focusRing}`}
      >
        <span
          className="flex aspect-square items-end rounded-sm p-3"
          style={{ background: `var(--chart-${(colorIndex(words.name) % 6) + 1})` }}
        >
          <span className="line-clamp-3 text-title font-semibold text-chart-ink">{words.name}</span>
        </span>
        <span className="truncate text-caption text-muted-foreground">
          {[
            t('dailyMixes.songsCount', { count: mix.tracks.length }),
            advanced && mix.fresh ? t('dailyMixes.freshCount', { count: mix.fresh }) : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </Link>
      {advanced ? (
        <p className="line-clamp-2 px-2 text-caption text-muted-foreground">{words.description}</p>
      ) : null}
      <div className="flex items-center gap-1 px-1">
        <button
          type="button"
          aria-label={t('dailyMixes.playMix', { name: words.name })}
          title={t('dailyMixes.playMix', { name: words.name })}
          onClick={() => playMix(mix)}
          className={`inline-flex min-h-6 min-w-6 items-center justify-center gap-1 rounded-sm px-1 text-caption text-muted-foreground hover:text-foreground ${focusRing}`}
        >
          <Icon name="play" className="size-4" />
          {t('dailyMixes.play')}
        </button>
      </div>
    </div>
  );
}

export interface DailyMixesRowProps {
  /** Passed in rather than read here, so this chunk shares no settings code with the shell's. */
  mode: 'simple' | 'advanced';
}

/**
 * "Your daily mixes" on Home (F42): up to six mixes, built at the first open of the day and the
 * same until tomorrow. Its own row beside "Made for you" (which F44 and F45 fill): simple mode shows
 * it only when there are mixes; advanced mode always shows it, with a sentence while there are none.
 * Its own chunk with the `dailyMixes` strings; Home's code only names it.
 */
export function DailyMixesRow({ mode }: DailyMixesRowProps) {
  const { t } = useTranslation();
  const { status, mixes } = useDailyMixes();
  // F78: the time-of-day mix first, then this week's New for you, then the day's mixes.
  const timeMix = useTimeOfDayMix();
  const newForYou = useNewForYou();
  const time = timeMix.mix;
  const week = newForYou.mix;
  const weekCard = week && (week.library.length || week.catalogue.length) ? week : null;
  const extra = (time ? 1 : 0) + (weekCard ? 1 : 0);
  const advanced = mode === 'advanced';
  const loading =
    status === 'loading' || timeMix.status === 'loading' || newForYou.status === 'loading';
  if (!mixes.length && !extra && (!advanced || loading)) return null;
  return (
    <Row
      title={t('dailyMixes.title')}
      empty={t('dailyMixes.empty')}
      emptyBody={t('dailyMixes.emptyBody')}
      count={mixes.length + extra}
    >
      {time ? (
        <RowItem key="time">
          <TimeMixCard mix={time} advanced={advanced} />
        </RowItem>
      ) : null}
      {weekCard ? (
        <RowItem key="new">
          <NewForYouCard mix={weekCard} advanced={advanced} />
        </RowItem>
      ) : null}
      {mixes.map((mix) => (
        <RowItem key={mix.id}>
          <DailyMixCard mix={mix} advanced={advanced} />
        </RowItem>
      ))}
    </Row>
  );
}
