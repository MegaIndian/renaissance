import type { Album, Artist, Playlist, Track } from '@renaissance/core';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { artistNameOf, playlistNameOf, titleOf } from '../lib/names';
import { Artwork, colorIndex } from './Artwork';
import { focusRing } from './focus';

const card = `group flex w-full flex-col gap-2 rounded-md p-2 text-left hover:bg-muted/40 ${focusRing}`;

/** Square art, title in body-strong, subtitle in caption (the mockup's grid). Mirrored on mobile. */
export function AlbumCard({
  album,
  note,
  action,
}: {
  album: Album;
  /** Said after the artist and year ("added by Kevin" (F87), "In your collection" (F86)). */
  note?: string | undefined;
  /** One control over the art's corner (the Library's "+"); kept outside the link. */
  action?: ReactNode;
}) {
  const { t } = useTranslation();
  const subtitle = [album.artistName || t('library.unknownArtist'), album.year, note]
    .filter(Boolean)
    .join(' · ');
  const link = (
    <Link to={`/album/${encodeURIComponent(album.id)}`} className={card}>
      <Artwork imageId={album.imageId} label={titleOf(album, t)} index={colorIndex(album.id)} />
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-body font-medium text-foreground">{titleOf(album, t)}</span>
        <span className="truncate text-caption text-muted-foreground">{subtitle}</span>
      </span>
    </Link>
  );
  if (!action) return link;
  return (
    <div className="relative">
      {link}
      <span className="absolute right-3 top-3 rounded-pill border border-border bg-card">
        {action}
      </span>
    </div>
  );
}

export function ArtistCard({ artist }: { artist: Artist }) {
  const { t } = useTranslation();
  const name = artistNameOf(artist, t);
  return (
    <Link to={`/artist/${encodeURIComponent(artist.id)}`} className={card}>
      <Artwork
        imageId={artist.imageId}
        label={name}
        index={colorIndex(artist.id)}
        rounded="rounded-pill"
      />
      <span className="truncate text-center text-body font-medium text-foreground">{name}</span>
    </Link>
  );
}

export function PlaylistCard({ playlist }: { playlist: Playlist }) {
  const { t } = useTranslation();
  return (
    <Link to={`/playlist/${encodeURIComponent(playlist.id)}`} className={card}>
      <Artwork
        imageId={playlist.imageId}
        label={playlistNameOf(playlist, t)}
        index={colorIndex(playlist.id)}
      />
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-body font-medium text-foreground">
          {playlistNameOf(playlist, t)}
        </span>
        <span className="truncate text-caption text-muted-foreground">
          {t('library.tracksCount', { count: playlist.trackCount })}
        </span>
      </span>
    </Link>
  );
}

/** A song as a square card for the home rows (simple mode shows these at 1.25×). */
export function TrackCard({ track, onPlay }: { track: Track; onPlay: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={onPlay}
      aria-label={t('actions.play', { title: titleOf(track, t) })}
      className={card}
    >
      <Artwork imageId={track.imageId} label={titleOf(track, t)} index={colorIndex(track.id)} />
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-body font-medium text-foreground">{titleOf(track, t)}</span>
        <span className="truncate text-caption text-muted-foreground">{track.artistName}</span>
      </span>
    </button>
  );
}

/** A plain text card for genres and years. */
export function LabelCard({
  to,
  title,
  subtitle,
  index,
}: {
  to: string;
  title: string;
  subtitle: string;
  index: number;
}) {
  return (
    <Link to={to} className={`${card} border border-border bg-card`}>
      <span
        className="flex aspect-video items-end rounded-sm p-3"
        style={{ background: `var(--chart-${(index % 6) + 1})` }}
      >
        <span className="truncate text-title font-semibold text-chart-ink">{title}</span>
      </span>
      <span className="truncate text-caption text-muted-foreground">{subtitle}</span>
    </Link>
  );
}
