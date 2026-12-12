import { formatDuration, sortItems } from '@renaissance/core';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router';

import { addToQueue, playNext, playNow } from '../lib/actions';
import { playlistNameOf } from '../lib/names';
import { createPlaylist } from '../lib/playlist-actions';
import { useLibrary } from '../lib/queries';
import {
  deleteSmart,
  duplicateSmart,
  reshuffleSmart,
  useSmartPlaylists,
  useSmartTracks,
} from '../lib/smart-playlists';
import { usePageTitle } from '../lib/title';
import { Artwork, colorIndex } from '../components/Artwork';
import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import { Menu } from '../components/Menu';
import { SmartBadge, SmartSummary } from '../components/SmartPlaylistCard';
import { TrackList } from '../components/TrackList';

/**
 * A smart playlist (F17): the songs its rules pick from the library on this device, live as the
 * library changes. Play, shuffle, edit, duplicate, save the songs as an ordinary Jellyfin playlist,
 * or delete (with undo).
 */
export function SmartPlaylistPage() {
  const { t } = useTranslation();
  const { id } = useParams();
  const navigate = useNavigate();
  const { ready } = useLibrary();
  const playlist = useSmartPlaylists().find((p) => p.id === id);
  const tracks = useSmartTracks(playlist);
  usePageTitle(playlist ? playlistNameOf(playlist, t) : undefined);
  // The playlist on screen went away (an undo of its duplicate, a delete in another tab): back to
  // the list instead of a page about something that is gone.
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (playlist) shown.current = playlist.id;
    else if (shown.current === id) void navigate('/library?section=playlists', { replace: true });
  }, [playlist, id, navigate]);

  if (!playlist) return ready ? <EmptyState title={t('smart.notFound')} quiet /> : null;
  const total = tracks.reduce((sum, x) => sum + x.duration, 0);

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end">
        <div className="w-40 shrink-0 sm:w-48">
          <Artwork
            imageId={undefined}
            label={playlistNameOf(playlist, t)}
            index={colorIndex(playlist.id)}
            size="lg"
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <SmartBadge />
          <h1 className="text-display font-semibold tracking-tight">
            {playlistNameOf(playlist, t)}
          </h1>
          <SmartSummary playlist={playlist} />
          <p className="text-caption text-muted-foreground">
            {[
              t('library.tracksCount', { count: tracks.length }),
              total ? formatDuration(total) : null,
              t('smart.live'),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <Button tone="primary" disabled={!tracks.length} onClick={() => playNow(tracks, 0)}>
              <Icon name="play" className="size-4" />
              {t('album.play')}
            </Button>
            <Button
              tone="secondary"
              disabled={!tracks.length}
              onClick={() => playNow(sortItems(tracks, 'random', 'asc', Date.now()), 0)}
            >
              <Icon name="shuffle" className="size-4" />
              {t('album.shuffle')}
            </Button>
            <Button
              tone="secondary"
              onClick={() => void navigate(`/smart/${encodeURIComponent(playlist.id)}/edit`)}
            >
              <Icon name="edit" className="size-4" />
              {t('smart.edit')}
            </Button>
            <Menu
              label={t('actions.more')}
              items={[
                {
                  key: 'next',
                  label: t('queue.playNext'),
                  icon: 'next',
                  disabled: !tracks.length,
                  onSelect: () => playNext(tracks, t),
                },
                {
                  key: 'queue',
                  label: t('queue.addToQueue'),
                  icon: 'queue',
                  disabled: !tracks.length,
                  onSelect: () => addToQueue(tracks, t),
                },
                ...(playlist.sort === 'random'
                  ? [
                      {
                        key: 'reshuffle',
                        label: t('smart.reshuffle'),
                        icon: 'shuffle' as const,
                        onSelect: () => reshuffleSmart(playlist, t),
                      },
                    ]
                  : []),
                {
                  key: 'duplicate',
                  label: t('smart.duplicate'),
                  icon: 'playlist',
                  onSelect: () => {
                    const copy = duplicateSmart(playlist, t);
                    void navigate(`/smart/${encodeURIComponent(copy.id)}`);
                  },
                },
                {
                  key: 'save',
                  label: t('smart.saveAsPlaylist'),
                  icon: 'plus',
                  disabled: !tracks.length,
                  // A snapshot: the Jellyfin copy does not follow the rules afterwards. Its toast and undo
                  // are the playlist actions'.
                  onSelect: () =>
                    void createPlaylist(
                      playlist.name,
                      tracks.map((x) => x.id),
                      t,
                    ),
                },
                {
                  key: 'delete',
                  label: t('smart.delete'),
                  icon: 'trash',
                  tone: 'danger',
                  onSelect: () => {
                    deleteSmart(playlist, t);
                    void navigate('/library?section=playlists');
                  },
                },
              ]}
            />
          </div>
        </div>
      </header>
      {tracks.length === 0 ? (
        <EmptyState title={t('smart.noTracks')} description={t('smart.noTracksBody')} />
      ) : (
        <TrackList tracks={tracks} />
      )}
    </div>
  );
}
