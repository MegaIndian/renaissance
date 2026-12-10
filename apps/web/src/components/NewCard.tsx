import { entryTracks } from '@renaissance/core';
import type { NewEntry } from '@renaissance/core';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { addToQueue, playNow } from '../lib/actions';
import { libraryStore } from '../lib/library';
import { titleOf } from '../lib/names';
import { Artwork, colorIndex } from './Artwork';
import { focusRing } from './focus';
import { Icon } from './Icon';

const iconButton = `inline-flex size-6 items-center justify-center rounded-sm border border-border bg-secondary text-secondary-foreground hover:bg-muted ${focusRing}`;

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
      : t('library.tracksCount', { count: entry.trackCount });
  const albumId = entry.kind === 'album' ? entry.album.id : entry.track.albumId;
  // The songs are read when tapped, so a card never holds a stale list after a refresh.
  const songs = () => entryTracks(entry, libraryStore.get().snapshot.tracks);
  const body = (
    <>
      <Artwork imageId={item.imageId} label={title} index={colorIndex(item.id)} />
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-body font-medium text-foreground">{title}</span>
        <span className="truncate text-caption text-muted-foreground">
          {[artist, detail].join(' · ')}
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
          onClick={() => playNow(songs(), 0)}
        >
          <Icon name="play" className="size-3.5" />
        </button>
        <button
          type="button"
          className={iconButton}
          aria-label={t('newInLibrary.addToQueue', { title })}
          onClick={() => addToQueue(songs(), t)}
        >
          <Icon name="queue" className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
