import type { Track } from '@renaissance/core';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

import { titleOf } from '../lib/names';
import { addToQueue, playNext, toggleFavorite } from '../lib/actions';
import { openDialog } from '../lib/dialogs';
import { libraryStore } from '../lib/library';
import { useMode } from '../lib/mode';
import { sessionStore } from '../lib/session';
import { useStoreSlice } from '../lib/useStore';
import { Menu } from './Menu';
import type { MenuItem } from './Menu';

/** The "more" menu every track row shares: queue, playlist, favourite and navigation actions. */
export function TrackMenu({
  track,
  extra = [],
  hideAlbumLink = false,
  hideArtistLink = false,
}: {
  track: Track;
  /** Context items, for example "Remove from playlist" or "Remove from queue". */
  extra?: MenuItem[];
  hideAlbumLink?: boolean;
  hideArtistLink?: boolean;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const mode = useMode();
  // Stars are advanced mode's (F18), once the cache has read the ratings; simple mode keeps the
  // heart alone. The hint follows the cache: the player's copy of a song does not.
  const server = useStoreSlice(sessionStore, (st) => !!st.adapter?.ratings);
  const rating = useStoreSlice(libraryStore, (st) =>
    mode !== 'advanced' || !server || !st.snapshot.ratingsSynced
      ? 'off'
      : ((st.snapshot.tracks.find((x) => x.id === track.id) ?? track).rating ?? 'none'),
  );
  const items: MenuItem[] = [
    { key: 'next', label: t('queue.playNext'), icon: 'next', onSelect: () => playNext([track], t) },
    {
      key: 'queue',
      label: t('queue.addToQueue'),
      icon: 'queue',
      onSelect: () => addToQueue([track], t),
    },
    {
      key: 'playlist',
      label: t('playlist.addTo'),
      icon: 'playlist',
      onSelect: () => openDialog({ kind: 'addToPlaylist', tracks: [track] }),
    },
    {
      key: 'favorite',
      label: track.isFavorite ? t('favorites.remove') : t('favorites.add'),
      icon: track.isFavorite ? 'heartFilled' : 'heart',
      onSelect: () => void toggleFavorite('track', track, t),
    },
    ...(rating !== 'off'
      ? [
          {
            key: 'rate',
            label: t('rating.rate'),
            icon: 'star' as const,
            hint: rating === 'none' ? t('rating.unrated') : t('rating.stars', { count: rating }),
            onSelect: () => openDialog({ kind: 'rate', track }),
          },
        ]
      : []),
    ...(track.albumId && !hideAlbumLink
      ? [
          {
            key: 'album',
            label: t('track.goToAlbum'),
            icon: 'album' as const,
            onSelect: () => void navigate(`/album/${encodeURIComponent(track.albumId ?? '')}`),
          },
        ]
      : []),
    ...(track.artistIds[0] && !hideArtistLink
      ? [
          {
            key: 'artist',
            label: t('track.goToArtist'),
            icon: 'person' as const,
            onSelect: () =>
              void navigate(`/artist/${encodeURIComponent(track.artistIds[0] ?? '')}`),
          },
        ]
      : []),
    ...extra,
  ];
  return <Menu label={t('track.menu', { title: titleOf(track, t) })} items={items} />;
}
