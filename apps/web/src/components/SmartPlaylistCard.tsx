import type { SmartPlaylist, SmartRule } from '@renaissance/core/smart-playlists';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { playlistNameOf } from '../lib/names';
import { useSmartTracks } from '../lib/smart-playlists';
import { Artwork, colorIndex } from './Artwork';
import { focusRing } from './focus';

const card = `group flex w-full flex-col gap-2 rounded-md p-2 text-left hover:bg-muted/40 ${focusRing}`;

/** The "Smart" tag beside a playlist made of rules, so it is never mistaken for a Jellyfin one. */
export function SmartBadge() {
  const { t } = useTranslation();
  return (
    <span className="inline-flex w-fit items-center rounded-pill border border-border px-2 text-caption text-muted-foreground">
      {t('smart.badge')}
    </span>
  );
}

/** A picked day (`2026-01-31`) the way the reader's language writes it, figures in Latin digits. */
function formatDay(day: string, language: string): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Intl.DateTimeFormat(language === 'gu' ? 'gu-IN-u-nu-latn' : language, {
    dateStyle: 'medium',
  }).format(new Date(y, m - 1, d));
}

/** One rule in words, for the summary under the playlist's name. */
export function describeRule(rule: SmartRule, t: TFunction, language = 'en'): string {
  const field = t(`smart.field.${rule.field}`);
  switch (rule.field) {
    case 'favorite':
      return rule.value ? t('smart.describe.favorite') : t('smart.describe.notFavorite');
    case 'year':
      return rule.from !== undefined && rule.to !== undefined
        ? t('smart.describe.yearBetween', { from: rule.from, to: rule.to })
        : rule.from !== undefined
          ? t('smart.describe.yearFrom', { from: rule.from })
          : t('smart.describe.yearTo', { to: rule.to });
    case 'lastPlayed':
      return t(`smart.describe.${rule.op}`, {
        field,
        value: 'days' in rule ? rule.days : 'date' in rule ? formatDay(rule.date, language) : '',
      });
    case 'added':
      return t(`smart.describe.${rule.op}`, { field, value: rule.days });
    default:
      return t(`smart.describe.${rule.op}`, { field, value: rule.value });
  }
}

/** The rules, the sort and the limit in one line. */
export function SmartSummary({ playlist }: { playlist: SmartPlaylist }) {
  const { t, i18n } = useTranslation();
  const rules = playlist.rules.map((r) => describeRule(r, t, i18n.language));
  const joiner = playlist.match === 'all' ? ` ${t('smart.and')} ` : ` ${t('smart.or')} `;
  return (
    <p className="text-caption text-muted-foreground">
      {[
        rules.length ? rules.join(joiner) : t('smart.everySong'),
        t(`smart.sort.${playlist.sort}`),
        playlist.limit
          ? playlist.limit.by === 'songs'
            ? t('smart.limitedSongs', { count: playlist.limit.value })
            : t('smart.limitedMinutes', { count: playlist.limit.value })
          : null,
      ]
        .filter(Boolean)
        .join(' · ')}
    </p>
  );
}

/** A smart playlist in the Playlists grid, with its badge and its live song count. */
export function SmartPlaylistCard({ playlist }: { playlist: SmartPlaylist }) {
  const { t } = useTranslation();
  const tracks = useSmartTracks(playlist);
  const name = playlistNameOf(playlist, t);
  return (
    <Link to={`/smart/${encodeURIComponent(playlist.id)}`} className={card}>
      <Artwork imageId={undefined} label={name} index={colorIndex(playlist.id)} />
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-body font-medium text-foreground">{name}</span>
        <span className="flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
          <SmartBadge />
          <span className="truncate">{t('library.tracksCount', { count: tracks.length })}</span>
        </span>
      </span>
    </Link>
  );
}
