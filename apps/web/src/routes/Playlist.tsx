import { useQueryClient } from '@tanstack/react-query';
import { formatDuration, sortItems } from '@renaissance/core';
import type { Track } from '@renaissance/core';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router';

import { playlistNameOf, titleOf } from '../lib/names';
import { addToQueue, playNext, playNow } from '../lib/actions';
import { movePlaylistEntry, removeFromPlaylist } from '../lib/playlist-actions';
import { openDialog } from '../lib/dialogs';
import { useMode } from '../lib/mode';
import { useDownloadedIds } from '../lib/downloaded';
import { useOffline } from '../lib/offline';
import { accountOf, useDownloadedTracks, useDownloads } from '../lib/downloads';
import { playlistSongIds, rememberPlaylistSongs } from '../lib/playlist-songs';
import { sessionStore } from '../lib/session';
import { useStoreValue } from '../lib/useStore';
import { usePlaylistTracks, useLibrary } from '../lib/queries';
import { usePageTitle } from '../lib/title';
import { usePlayer } from '../lib/usePlayer';
import { Artwork, colorIndex } from '../components/Artwork';
import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { FavoriteButton } from '../components/FavoriteButton';
import { Icon } from '../components/Icon';
import { KeepDownloaded } from '../components/KeepDownloaded';
import { Menu } from '../components/Menu';
import { DraggableRow } from '../components/QueueList';
import { useTrackRowHeight } from '../components/TrackList';
import { TrackRow } from '../components/TrackRow';
import { VirtualList } from '../components/VirtualList';

/**
 * Playlist page (F13): rename, delete, add, remove, drag to reorder (Move up and Move down in each
 * row's menu for the keyboard), every change synced with Jellyfin and shown in a toast. The rows
 * render through the same virtual list as the songs list, so a 3,000-song playlist is a few dozen
 * rows in the DOM (func AJ). Keep downloaded (F37) keeps it on the device, following the server.
 */
export function PlaylistPage() {
  const mode = useMode();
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
  const { session } = useStoreValue(sessionStore);
  const account = session ? accountOf() : undefined;
  const { done, groups } = useDownloads();
  const holdsDownloads = groups.length > 0;
  // While this account holds downloads, which songs the playlist holds is kept on the device (Q19).
  useEffect(() => {
    if (entries.data && playlist && account && holdsDownloads)
      void rememberPlaylistSongs(
        account,
        playlist,
        entries.data.map((entry) => entry.id),
      );
  }, [entries.data, playlist, account, holdsDownloads]);
  // The server cannot list it (offline, Q19): the songs kept for it, from the library or their
  // downloads, the ones not downloaded dimmed, with any of its own download's songs they lack.
  const kept = useDownloadedTracks('playlist', id);
  const [keptIds, setKeptIds] = useState<{ id: string; ids: string[] | undefined } | null>(null);
  const listed = !!entries.data;
  useEffect(() => {
    if (listed || !id || !account) return;
    let live = true;
    void playlistSongIds(account, id).then((ids) => {
      if (live) setKeptIds({ id, ids });
    });
    return () => {
      live = false;
    };
  }, [listed, id, account]);
  const remembered = useMemo(() => {
    const ids = !entries.data && keptIds && keptIds.id === id ? keptIds.ids : undefined;
    if (!ids) return undefined;
    const byId = new Map<string, Track>(snapshot.tracks.map((track) => [track.id, track]));
    for (const record of done.values())
      if (!byId.has(record.trackId)) byId.set(record.trackId, record.track);
    const list = ids.flatMap((trackId) => byId.get(trackId) ?? []);
    const listedIds = new Set(list.map((track) => track.id));
    return [...list, ...(kept ?? []).filter((track) => !listedIds.has(track.id))];
  }, [entries.data, keptIds, id, snapshot.tracks, done, kept]);
  const known = remembered ?? kept;
  // Then the rows are not the server's entries; offline the server cannot take a change either:
  // nothing that changes the playlist is offered.
  const fromDownloads = !entries.data && !!known;
  const offline = useOffline();
  const readOnly = fromDownloads || offline;
  const tracks = useMemo(
    () => entries.data ?? known?.map((track, i) => ({ ...track, entryId: `download-${i}` })) ?? [],
    [entries.data, known],
  );
  const downloadedIds = useDownloadedIds();
  // Offline only downloaded songs play: Play needs one (it passes over the others).
  const playable = offline
    ? tracks.some((track) => downloadedIds.has(track.id))
    : tracks.length > 0;
  const currentId = player.queue.items[player.queue.index]?.id;
  const paused = player.status !== 'playing' && player.status !== 'loading';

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
              t('library.tracksCount', {
                count: fromDownloads ? playlist.trackCount : tracks.length || playlist.trackCount,
              }),
              fromDownloads || !total ? null : formatDuration(total),
              t('playlist.synced'),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <Button tone="primary" disabled={!playable} onClick={() => playNow(tracks, 0)}>
              <Icon name="play" className="size-4" />
              {t('album.play')}
            </Button>
            <Button
              tone="secondary"
              disabled={!playable}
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
                  disabled: readOnly,
                  onSelect: () => openDialog({ kind: 'renamePlaylist', playlist }),
                },
                {
                  key: 'next',
                  label: t('queue.playNext'),
                  icon: 'next',
                  disabled: !playable,
                  onSelect: () => playNext(tracks, t),
                },
                {
                  key: 'queue',
                  label: t('queue.addToQueue'),
                  icon: 'queue',
                  disabled: !playable,
                  onSelect: () => addToQueue(tracks, t),
                },
                {
                  key: 'delete',
                  label: t('playlist.delete'),
                  icon: 'trash',
                  tone: 'danger',
                  disabled: readOnly,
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
          {mode === 'advanced' ? (
            <KeepDownloaded
              id={playlist.id}
              name={playlistNameOf(playlist, t)}
              imageId={playlist.imageId}
              tracks={tracks}
            />
          ) : null}
        </div>
      </header>
      {entries.isLoading && !offline ? null : tracks.length === 0 ? (
        offline && !entries.data ? (
          <EmptyState title={t('playlist.offlineEmpty')} quiet />
        ) : (
          <EmptyState title={t('playlist.noTracks')} description={t('playlist.noTracksBody')} />
        )
      ) : (
        <VirtualList
          items={tracks}
          rowHeight={rowHeight}
          label={t('library.tracks')}
          keyOf={(entry) => entry.entryId}
          renderItem={(entry, i) =>
            readOnly ? (
              <TrackRow
                track={entry}
                index={i}
                playing={entry.id === currentId}
                paused={paused}
                onPlay={() => playNow(tracks, i)}
              />
            ) : (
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
            )
          }
        />
      )}
    </div>
  );
}
