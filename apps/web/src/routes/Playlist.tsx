import { useQueryClient } from '@tanstack/react-query';
import { formatDuration, sortItems } from '@renaissance/core';
import type { PlaylistEntry } from '@renaissance/core';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router';

import { playlistNameOf, titleOf } from '../lib/names';
import { addToQueue, playNext, playNow } from '../lib/actions';
import { movePlaylistEntry, removeFromPlaylist } from '../lib/playlist-actions';
import { openDialog } from '../lib/dialogs';
import { usePlaylistTracks, useLibrary } from '../lib/queries';
import { useSelection } from '../lib/selection';
import { usePageTitle } from '../lib/title';
import { usePlayer } from '../lib/usePlayer';
import { Artwork, colorIndex } from '../components/Artwork';
import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { FavoriteButton } from '../components/FavoriteButton';
import { Icon } from '../components/Icon';
import { Menu } from '../components/Menu';
import { DraggableRow } from '../components/QueueList';
import { SelectionControls } from '../components/Selection';
import { useTrackRowHeight } from '../components/TrackList';
import { TrackRow } from '../components/TrackRow';
import { VirtualList } from '../components/VirtualList';

/**
 * Playlist page (F13): rename, delete, add, remove, drag to reorder (Move up and Move down in each
 * row's menu for the keyboard), every change synced with Jellyfin and shown in a toast. The rows
 * render through the same virtual list as the songs list, so a 3,000-song playlist is a few dozen
 * rows in the DOM (func AJ).
 */
export function PlaylistPage() {
  const { t } = useTranslation();
  const { id } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { snapshot, ready } = useLibrary();
  const { playlists } = snapshot;
  const playlist = playlists.find((p) => p.id === id);
  usePageTitle(playlist ? playlistNameOf(playlist, t) : undefined);
  const entries = usePlaylistTracks(id);
  const player = usePlayer();
  const rowHeight = useTrackRowHeight();
  const [dragging, setDragging] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const tracks = useMemo(() => entries.data ?? [], [entries.data]);
  const currentId = player.queue.items[player.queue.index]?.id;
  const paused = player.status !== 'playing' && player.status !== 'loading';
  const order = useMemo(() => tracks.map((e) => e.entryId), [tracks]);
  const selection = useSelection(order);
  const picked = useMemo(
    () => tracks.filter((e) => selection.selection.keys.has(e.entryId)),
    [tracks, selection.selection],
  );

  // While the cache loads from disk the playlist is not known yet; say nothing rather than "gone".
  if (!playlist) return ready ? <EmptyState title={t('playlist.notFound')} quiet /> : null;
  const total = tracks.reduce((sum, x) => sum + x.duration, 0);

  const drop = (to: number): void => {
    if (dragging === null) return;
    const from = dragging;
    setDragging(null);
    setOver(null);
    const entry = tracks[from];
    if (from === to || !entry) return;
    void movePlaylistEntry(playlist, entry.entryId, to, titleOf(entry, t), t, queryClient);
  };

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end">
        <div className="w-40 shrink-0 sm:w-48">
          <Artwork
            imageId={playlist.imageId}
            label={playlistNameOf(playlist, t)}
            index={colorIndex(playlist.id)}
            size="lg"
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <h1 className="text-display font-semibold tracking-tight">
            {playlistNameOf(playlist, t)}
          </h1>
          <p className="text-caption text-muted-foreground">
            {[
              t('library.tracksCount', { count: tracks.length || playlist.trackCount }),
              total ? formatDuration(total) : null,
              t('playlist.synced'),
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
            <FavoriteButton kind="playlist" item={playlist} />
            <Menu
              label={t('actions.more')}
              items={[
                {
                  key: 'rename',
                  label: t('playlist.rename'),
                  icon: 'edit',
                  onSelect: () => openDialog({ kind: 'renamePlaylist', playlist }),
                },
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
                {
                  key: 'delete',
                  label: t('playlist.delete'),
                  icon: 'trash',
                  tone: 'danger',
                  onSelect: () =>
                    openDialog({
                      kind: 'deletePlaylist',
                      playlist,
                      entries: tracks,
                      onDeleted: () => void navigate('/library?section=playlists'),
                    }),
                },
              ]}
            />
          </div>
        </div>
      </header>
      <SelectionControls
        selection={selection}
        tracks={picked}
        remove={{
          label: t('playlist.removeFrom'),
          run: () =>
            void removeFromPlaylist(
              playlist,
              picked.map((e) => e.entryId),
              picked[0] ? titleOf(picked[0], t) : '',
              t,
              queryClient,
              {
                tracks: picked,
                message: t('selection.removedFromPlaylist', {
                  count: picked.length,
                  name: playlistNameOf(playlist, t),
                }),
              },
            ),
        }}
      />
      {entries.isLoading ? null : tracks.length === 0 ? (
        <EmptyState title={t('playlist.noTracks')} description={t('playlist.noTracksBody')} />
      ) : (
        <VirtualList
          items={tracks}
          rowHeight={rowHeight}
          label={t('library.tracks')}
          keyOf={(entry) => entry.entryId}
          {...(selection.active
            ? { selectedOf: (entry: PlaylistEntry) => selection.selection.keys.has(entry.entryId) }
            : {})}
          renderItem={(entry, i) => (
            <DraggableRow
              onDragStart={() => setDragging(i)}
              onDragOver={() => setOver(i)}
              onDragLeave={() => setOver((o) => (o === i ? null : o))}
              onDrop={() => drop(i)}
              onDragEnd={() => {
                setDragging(null);
                setOver(null);
              }}
              target={over === i && dragging !== i}
            >
              <TrackRow
                track={entry}
                index={i}
                playing={entry.id === currentId}
                paused={paused}
                onPlay={() => playNow(tracks, i)}
                dragHandleProps={{ 'aria-label': t('queue.dragHandle'), role: 'img' }}
                select={selection.row(entry.entryId)}
                menuExtra={[
                  {
                    key: 'up',
                    label: t('queue.moveUp'),
                    icon: 'arrowUp',
                    disabled: i === 0,
                    onSelect: () =>
                      void movePlaylistEntry(
                        playlist,
                        entry.entryId,
                        i - 1,
                        titleOf(entry, t),
                        t,
                        queryClient,
                      ),
                  },
                  {
                    key: 'down',
                    label: t('queue.moveDown'),
                    icon: 'arrowDown',
                    disabled: i === tracks.length - 1,
                    onSelect: () =>
                      void movePlaylistEntry(
                        playlist,
                        entry.entryId,
                        i + 1,
                        titleOf(entry, t),
                        t,
                        queryClient,
                      ),
                  },
                  {
                    key: 'remove',
                    label: t('playlist.removeFrom'),
                    icon: 'close',
                    tone: 'danger',
                    onSelect: () =>
                      void removeFromPlaylist(
                        playlist,
                        [entry.entryId],
                        titleOf(entry, t),
                        t,
                        queryClient,
                        { tracks: [entry] },
                      ),
                  },
                ]}
              />
            </DraggableRow>
          )}
        />
      )}
    </div>
  );
}
