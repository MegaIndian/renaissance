import type { Track } from '@renaissance/core';
import { topSongIds } from '@renaissance/core/year-review';
import type { YearTop } from '@renaissance/core/year-review';
import { useMemo, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router';

import { playNow } from '../lib/actions';
import { useMode } from '../lib/mode';
import { createPlaylist } from '../lib/playlist-actions';
import { useSession, useSnapshot } from '../lib/queries';
import { toast } from '../lib/toast';
import { useYearReview, yearFromParam } from '../lib/year';
import { Artwork } from '../components/Artwork';
import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { focusRing } from '../components/focus';
import { Icon } from '../components/Icon';
import { SignedOut } from '../components/SignedOut';

const YEAR = { kind: 'year' } as const;
/** How many songs "Play your top songs" and "Save as playlist" take. */
export const TOP_SONGS = 25;

/** The language's locale with Latin digits, which Gujarati keeps for figures (AGENTS.md "Strings"). */
function locale(language: string): string {
  return `${language === 'gu' ? 'gu' : 'en'}-u-nu-latn`;
}

const minutesOf = (seconds: number): number => Math.round(seconds / 60);

/** `YYYY-MM-DD` as "3 March" in the language. */
function dayName(day: string, language: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Intl.DateTimeFormat(locale(language), { day: 'numeric', month: 'long' }).format(
    new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1),
  );
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-card px-4 py-3">
      <span className="text-caption text-muted-foreground">{label}</span>
      <span className="text-title font-semibold break-words">{value}</span>
      {note ? <span className="text-caption text-muted-foreground">{note}</span> : null}
    </div>
  );
}

/** "12 plays · 40 minutes", and in advanced mode how many of the plays each source counted. */
function figures(item: YearTop, t: TFunction, advanced: boolean): string {
  const plays = t('year.playsCount', { count: item.plays });
  const split =
    advanced && item.serverPlays
      ? ` (${t('year.playsSplit', { log: item.logPlays, server: item.serverPlays })})`
      : !advanced && item.serverPlays
        ? ` ${t('year.estimate')}`
        : '';
  return `${plays}${split} · ${t('year.minutesCount', { count: minutesOf(item.seconds) })}`;
}

function TopList({
  title,
  items,
  art,
  to,
}: {
  title: string;
  items: YearTop[];
  art: boolean;
  /** Where a row links; `undefined` for an item the library no longer has. */
  to?: (item: YearTop) => string | undefined;
}) {
  const { t } = useTranslation();
  const advanced = useMode() === 'advanced';
  if (!items.length) return null;
  return (
    <section className="flex flex-col gap-2" aria-label={title}>
      <h2 className="text-heading font-semibold">{title}</h2>
      <ol className="flex flex-col rounded-md border border-border bg-card">
        {items.map((item, i) => {
          const name = item.name || (art ? t('year.unknownTitle') : t('year.unknownArtist'));
          const body = (
            <>
              <span className="w-5 shrink-0 text-right text-caption text-muted-foreground">
                {i + 1}
              </span>
              {art ? <Artwork imageId={item.imageId} label={name} index={i} size="xs" /> : null}
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-body font-medium">{name}</span>
                <span className="truncate text-caption text-muted-foreground">
                  {[item.detail, figures(item, t, advanced)].filter(Boolean).join(' · ')}
                </span>
              </span>
            </>
          );
          const link = to?.(item);
          return (
            <li key={item.id} className="border-b border-border last:border-b-0">
              {link ? (
                <Link
                  to={link}
                  className={`flex min-w-0 items-center gap-3 px-3 py-2 hover:bg-muted ${focusRing}`}
                >
                  {body}
                </Link>
              ) : (
                <div className="flex min-w-0 items-center gap-3 px-3 py-2">{body}</div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/**
 * Year in review (F48): minutes, days, top artists, albums and songs, the busiest month, the
 * longest streak, the first song and the songs new this year, from the listening log (exact) with
 * Jellyfin's play counts for what the log does not have (marked as about). Simple mode keeps the
 * headline figures and the top lists; advanced adds where each count came from, skips and the
 * genre and mood. Play and save take the top 25 songs.
 */
export function Year({ now = new Date() }: { now?: Date }) {
  const { t, i18n } = useTranslation();
  const session = useSession();
  const mode = useMode();
  const advanced = mode === 'advanced';
  const navigate = useNavigate();
  const params = useParams();
  const year = yearFromParam(params.year, now);
  const { ready, review, years, events } = useYearReview(year, now);
  const { tracks, albums, artists } = useSnapshot();
  const byId = useMemo(() => new Map(tracks.map((x) => [x.id, x])), [tracks]);
  const known = useMemo(
    () => new Set([...albums.map((a) => a.id), ...artists.flatMap((a) => a.ids ?? [a.id])]),
    [albums, artists],
  );
  const [saving, setSaving] = useState(false);
  const title = t('year.title', { year });

  if (session.status === 'signedOut') return <SignedOut title={title} />;

  const topSongs = (): Track[] =>
    topSongIds({ year, events, library: tracks }, TOP_SONGS, (id) => byId.has(id)).flatMap(
      (id) => byId.get(id) ?? [],
    );
  const play = () => {
    const songs = topSongs();
    if (songs.length) playNow(songs, 0, YEAR);
    else toast(t('year.nothingToPlay'));
  };
  const save = async () => {
    const songs = topSongs();
    if (!songs.length) {
      toast(t('year.nothingToPlay'));
      return;
    }
    setSaving(true);
    try {
      await createPlaylist(
        t('year.playlistName', { year }),
        songs.map((s) => s.id),
        t,
      );
    } finally {
      setSaving(false);
    }
  };

  const choices = years.includes(year) ? years : [year, ...years].sort((a, b) => b - a);
  const switcher =
    choices.length > 1 ? (
      <label className="flex items-center gap-2 text-caption text-muted-foreground">
        {t('year.pick')}
        <select
          value={year}
          onChange={(e) => void navigate(`/year/${e.target.value}`)}
          className="min-h-6 rounded-sm border border-border bg-card px-2 py-1 text-body text-foreground"
        >
          {choices.map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </select>
      </label>
    ) : null;

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-display font-semibold tracking-tight">{title}</h1>
      {switcher}
    </div>
  );

  if (!ready || !review) {
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-6">
        {header}
        <p className="text-body text-muted-foreground" role="status">
          {t('year.loading')}
        </p>
      </div>
    );
  }

  const plays = review.log.plays + review.server.plays;
  if (!plays) {
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-6">
        {header}
        <EmptyState title={t('year.empty', { year })} description={t('year.emptyBody')} />
      </div>
    );
  }

  const minutes = minutesOf(review.log.seconds + review.server.seconds);
  const monthName = review.topMonth
    ? new Intl.DateTimeFormat(locale(i18n.language), { month: 'long' }).format(
        new Date(year, review.topMonth.month - 1, 1),
      )
    : null;
  const logStart = review.logStart
    ? new Intl.DateTimeFormat(locale(i18n.language), { dateStyle: 'long' }).format(
        new Date(review.logStart),
      )
    : null;

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      {header}

      <div className="flex flex-wrap gap-2">
        <Button tone="primary" onClick={play}>
          <Icon name="play" className="size-4" />
          {t('year.play')}
        </Button>
        <Button tone="secondary" onClick={() => void save()} disabled={saving}>
          <Icon name="playlist" className="size-4" />
          {t('year.save')}
        </Button>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        <Stat
          label={t('year.minutes')}
          value={`${review.server.plays ? `${t('year.estimate')} ` : ''}${t('year.minutesCount', { count: minutes })}`}
          {...(review.server.plays
            ? {
                note: t('year.minutesSplit', {
                  log: minutesOf(review.log.seconds),
                  server: minutesOf(review.server.seconds),
                }),
              }
            : {})}
        />
        <Stat label={t('year.days')} value={t('year.daysCount', { count: review.days })} />
        {review.streak ? (
          <Stat
            label={t('year.streak')}
            value={t('year.daysCount', { count: review.streak.days })}
            note={t('year.streakRange', {
              from: dayName(review.streak.from, i18n.language),
              to: dayName(review.streak.to, i18n.language),
            })}
          />
        ) : null}
        {monthName ? <Stat label={t('year.topMonth')} value={monthName} /> : null}
        {review.firstSong ? (
          <Stat
            label={review.partial ? t('year.firstSongPartial') : t('year.firstSong')}
            value={review.firstSong.title || t('year.unknownTitle')}
            note={review.firstSong.artistName || t('year.unknownArtist')}
          />
        ) : null}
        {review.log.plays ? (
          <Stat
            label={t('year.newToYou')}
            value={t('year.newToYouCount', { count: review.newToYou })}
          />
        ) : null}
        {review.topGenre ? <Stat label={t('year.topGenre')} value={review.topGenre.name} /> : null}
        {review.topMood ? (
          <Stat label={t('year.topMood')} value={t(`mood.word.${review.topMood.name}`)} />
        ) : null}
        {advanced && review.log.skips ? (
          <Stat label={t('year.skips')} value={t('year.skipsCount', { count: review.log.skips })} />
        ) : null}
      </div>

      <TopList
        title={t('year.topArtists')}
        items={review.topArtists}
        art={false}
        to={(a) => (known.has(a.id) ? `/artist/${a.id}` : undefined)}
      />
      <TopList
        title={t('year.topAlbums')}
        items={review.topAlbums}
        art
        to={(a) => (known.has(a.id) ? `/album/${a.id}` : undefined)}
      />
      <TopList title={t('year.topSongs')} items={review.topTracks} art />

      <section
        className="flex flex-col gap-1 rounded-md border border-border bg-card px-4 py-3 text-caption text-muted-foreground"
        aria-label={t('year.sourcesTitle')}
      >
        <h2 className="text-body font-semibold text-foreground">{t('year.sourcesTitle')}</h2>
        <p>{logStart ? t('year.sourceLog', { date: logStart }) : t('year.sourceLogNone')}</p>
        {review.server.plays || review.partial ? <p>{t('year.sourceServer')}</p> : null}
        {advanced || review.partial ? <p>{t('year.sourceCalendar')}</p> : null}
      </section>
    </div>
  );
}
