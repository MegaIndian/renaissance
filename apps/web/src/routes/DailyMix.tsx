import { formatDuration } from '@renaissance/core';
import {
  NEW_FOR_YOU_ID,
  TIME_MIX_ID,
  nextPartChange,
  playedInPart,
  wordsForTimeMix,
} from '@renaissance/core';
import type { DailyMixLabel, DailyMixWords, FacetKind, TimeMix } from '@renaissance/core';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router';

import { playMix, queueMix, shuffleMix, useDailyMixes } from '../lib/daily-mixes';
import { useMode } from '../lib/mode';
import { usePageTitle } from '../lib/title';
import { usePlayer } from '../lib/usePlayer';
import { colorIndex } from '../components/Artwork';
import { Button, LinkButton } from '../components/Button';
import { useMixWords } from '../components/DailyMixesRow';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import { useTrackRowHeight } from '../components/TrackList';
import { TrackRow } from '../components/TrackRow';
import { VirtualList } from '../components/VirtualList';
import type { DailyMix as Mix } from '@renaissance/core';
import { useTimeOfDayMix } from '../lib/more-mixes';
import { NewForYouPage } from './NewForYou';

const FACETS: readonly FacetKind[] = ['language', 'mood', 'energy', 'decade', 'genre', 'artist'];

/**
 * Which features shaped the mix, for advanced mode: "language, mood, era". The artist counts only
 * for an artist's mix; elsewhere it is just who the description names.
 */
function facetsOf(label: DailyMixLabel, t: TFunction): string {
  return FACETS.filter(
    (f) => label[f] !== undefined && (f !== 'artist' || label.facet === 'artist'),
  )
    .map((f) => t(`dailyMixes.facet.${f}`))
    .join(', ');
}

/** "12 December" in the language, Latin digits (AGENTS.md "Strings"). */
function dayLabel(day: string, language: string): string {
  return new Intl.DateTimeFormat(`${language === 'gu' ? 'gu' : 'en'}-u-nu-latn`, {
    day: 'numeric',
    month: 'long',
  }).format(new Date(`${day}T12:00:00`));
}

/**
 * A mix's page. `words` and `details` stand in for the daily mix's own (the time-of-day mix, F78,
 * names itself and says when it changes).
 */
function MixPage({
  mix,
  day,
  words: given,
  details,
}: {
  mix: Mix;
  day: string;
  words?: DailyMixWords;
  details?: string;
}) {
  const { t, i18n } = useTranslation();
  const own = useMixWords(mix);
  const words = given ?? own;
  usePageTitle(words.name);
  const advanced = useMode() === 'advanced';
  const player = usePlayer();
  const rowHeight = useTrackRowHeight();
  const currentId = player.queue.items[player.queue.index]?.id;
  const paused = player.status !== 'playing' && player.status !== 'loading';
  const fresh = new Set(mix.freshIds);
  const total = mix.tracks.reduce((sum, x) => sum + x.duration, 0);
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
              t('dailyMixes.songsCount', { count: mix.tracks.length }),
              total ? formatDuration(total) : null,
              advanced && mix.fresh ? t('dailyMixes.freshCount', { count: mix.fresh }) : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {advanced ? (
            <p className="text-caption text-muted-foreground">
              {details ??
                [
                  t('dailyMixes.today', { date: dayLabel(day, i18n.language) }),
                  t('dailyMixes.basedOn', { facets: facetsOf(mix.label, t) }),
                ].join(' ')}
            </p>
          ) : null}
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <Button tone="primary" onClick={() => playMix(mix)}>
              <Icon name="play" className="size-4" />
              {t('dailyMixes.play')}
            </Button>
            <Button tone="secondary" onClick={() => shuffleMix(mix)}>
              <Icon name="shuffle" className="size-4" />
              {t('dailyMixes.shuffle')}
            </Button>
            <Button tone="secondary" onClick={() => queueMix(mix, t)}>
              <Icon name="queue" className="size-4" />
              {t('dailyMixes.addToQueue')}
            </Button>
          </div>
        </div>
      </header>
      <VirtualList
        items={mix.tracks}
        rowHeight={rowHeight}
        label={t('library.tracks')}
        keyOf={(track) => track.id}
        renderItem={(track, i) => (
          <TrackRow
            track={track}
            index={i}
            playing={track.id === currentId}
            paused={paused}
            onPlay={() => playMix(mix, i)}
            {...(advanced && fresh.has(track.id)
              ? { subtitle: `${t('dailyMixes.newToYou')} · ${track.artistName}` }
              : {})}
          />
        )}
      />
    </div>
  );
}

/** "7:00 am" in the language, Latin digits. */
function timeLabel(at: Date, language: string): string {
  return new Intl.DateTimeFormat(`${language === 'gu' ? 'gu' : 'en'}-u-nu-latn`, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(at);
}

/** Advanced mode's line for the time-of-day mix: how much is played then, and when it changes. */
function timeDetails(mix: TimeMix, t: TFunction, language: string): string {
  const when = t(`dailyMixes.time.when.${mix.time.part}`);
  return [
    playedInPart(mix.time)
      ? t('dailyMixes.time.share', { share: Math.round(mix.time.share * 100), when })
      : t('dailyMixes.time.noShare', { when }),
    t('dailyMixes.time.changes', { time: timeLabel(nextPartChange(new Date()), language) }),
  ].join(' ');
}

/** The time-of-day mix (F78) at `/mix/time`: the same page, and it changes with the day. */
function TimeMixPage() {
  const { t, i18n } = useTranslation();
  const { status, mix } = useTimeOfDayMix();
  const words = useTimeMixWordsOrNull(mix);
  if (mix && words)
    return (
      <MixPage
        mix={mix}
        day={mix.time.day}
        words={words}
        details={timeDetails(mix, t, i18n.language)}
      />
    );
  if (status === 'loading') return null;
  return <MixMissing />;
}

function useTimeMixWordsOrNull(mix: TimeMix | null): DailyMixWords | null {
  const { t, i18n } = useTranslation();
  return mix ? wordsForTimeMix(mix, t, i18n.language) : null;
}

function MixMissing() {
  const { t } = useTranslation();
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

/**
 * A daily mix (F42) at `/mix/:id`: its name and description in words, Play, Shuffle and Add to
 * queue, and its songs. Advanced mode adds the day it was made, what it was built from, and which
 * songs are new to the listener. Mixes change daily, so yesterday's address says so and links Home.
 */
export function DailyMix() {
  const { id } = useParams();
  // F78's two mixes share the address and the page.
  if (id === TIME_MIX_ID) return <TimeMixPage />;
  if (id === NEW_FOR_YOU_ID) return <NewForYouPage />;
  return <DayMix id={id} />;
}

function DayMix({ id }: { id: string | undefined }) {
  const { status, mixes, day } = useDailyMixes();
  const mix = mixes.find((m) => m.id === id);
  if (mix) return <MixPage mix={mix} day={day} />;
  if (status === 'loading') return null;
  return <MixMissing />;
}
