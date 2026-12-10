import { entryTracks } from '@renaissance/core';
import type { NewEntry, Track } from '@renaissance/core';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { addToQueue, playNow } from '../lib/actions';
import { libraryStore } from '../lib/library';
import { swallow } from '../lib/log';
import { queryKeys } from '../lib/queries';
import { titleOf } from '../lib/names';
import { sessionStore } from '../lib/session';
import { toast } from '../lib/toast';
import { Artwork, colorIndex } from './Artwork';
import { focusRing } from './focus';
import { Icon } from './Icon';

/**
 * Every song behind a card, read when tapped so it is never stale: the cache first, the server when
 * the cache holds the album but not yet its songs (a first sync still paging them in), through the
 * album page's query so a second tap or the album page reuses the answer.
 */
async function songsOf(entry: NewEntry, client: QueryClient): Promise<Track[]> {
  const cached = entryTracks(entry, libraryStore.get().snapshot.tracks);
  if (cached.length || entry.kind === 'track') return cached;
  const { adapter, session } = sessionStore.get();
  if (!adapter || !session) return [];
  const id = entry.album.id;
  return client
    .fetchQuery({
      queryKey: queryKeys.albumTracks(id),
      queryFn: () => adapter.library(session).albumTracks(id),
    })
    .catch((error: unknown) => {
      swallow('new card album tracks')(error);
      return [];
    });
}

/** The latest tap on any card: a slow server answer to an older tap never replaces a newer queue. */
let lastTap = 0;

const iconButton = `inline-flex size-6 items-center justify-center rounded-sm border border-border bg-secondary text-secondary-foreground hover:bg-muted disabled:cursor-wait disabled:text-muted-foreground ${focusRing}`;

/**
 * One album or single on the New in your library page and the Home row (F46): art and title open
 * the album, the line under it says who and how many songs, and two quiet buttons play it or add it
 * to the queue. Neither button is the primary blue: a screen of cards has no one action that matters.
 */
export function NewCard({ entry }: { entry: NewEntry }) {
  const { t } = useTranslation();
  const item = entry.kind === 'album' ? entry.album : entry.track;
  const title = titleOf(item, t);
  const artist = item.artistName || t('library.unknownArtist');
  const detail =
    entry.kind === 'track' || entry.single
      ? t('newInLibrary.single')
      : entry.trackCount
        ? t('library.tracksCount', { count: entry.trackCount })
        : null;
  const albumId = entry.kind === 'album' ? entry.album.id : entry.track.albumId;
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  // Nothing to send (the server is down too) says so rather than emptying the queue.
  const withSongs = (act: (songs: Track[]) => void) => () => {
    const tap = ++lastTap;
    setBusy(true);
    void songsOf(entry, client).then((songs) => {
      setBusy(false);
      if (tap !== lastTap) return;
      if (songs.length) act(songs);
      else toast(t('error.failed'), { tone: 'danger' });
    });
  };
  const body = (
    <>
      <Artwork imageId={item.imageId} label={title} index={colorIndex(item.id)} />
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-body font-medium text-foreground">{title}</span>
        <span className="truncate text-caption text-muted-foreground">
          {[artist, detail].filter(Boolean).join(' · ')}
        </span>
      </span>
    </>
  );
  return (
    <div className="flex w-full flex-col gap-1 rounded-md border border-border bg-card p-2">
      {albumId ? (
        <Link
          to={`/album/${encodeURIComponent(albumId)}`}
          className={`flex flex-col gap-2 rounded-sm hover:opacity-90 ${focusRing}`}
        >
          {body}
        </Link>
      ) : (
        <div className="flex flex-col gap-2">{body}</div>
      )}
      <div className="flex gap-1">
        <button
          type="button"
          className={iconButton}
          aria-label={t('actions.play', { title })}
          disabled={busy}
          onClick={withSongs((songs) => playNow(songs, 0))}
        >
          <Icon name="play" className="size-3.5" />
        </button>
        <button
          type="button"
          className={iconButton}
          aria-label={t('newInLibrary.addToQueue', { title })}
          disabled={busy}
          onClick={withSongs((songs) => addToQueue(songs, t))}
        >
          <Icon name="queue" className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
