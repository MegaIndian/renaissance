import type { Track } from '@renaissance/core';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { playNow } from '../lib/actions';
import { useSelection } from '../lib/selection';
import { usePlayer } from '../lib/usePlayer';
import { SelectionControls } from './Selection';
import { TrackRow, trackRowHeightPx } from './TrackRow';
import { VirtualList } from './VirtualList';

/** The row height follows the root font size (simple mode, the browser's own setting). */
export function useTrackRowHeight(): number {
  const [height, setHeight] = useState(trackRowHeightPx);
  useEffect(() => {
    const measure = (): void => setHeight(trackRowHeightPx());
    measure();
    const observer = new MutationObserver(measure);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-mode'],
    });
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);
  return height;
}

/**
 * Songs: a virtualised list of `TrackRow`s that reads the player so the current row is marked.
 * Any screen with a list of songs (Library, Artist, Favourites, Search, the Library's "Mine" rows)
 * renders this; a play starts the whole list from the chosen row. Rows can be picked for bulk
 * actions (F16) through the Select button above the list.
 */
export function TrackList({
  tracks,
  showNumber = false,
  hideAlbumLink = false,
}: {
  tracks: Track[];
  showNumber?: boolean;
  hideAlbumLink?: boolean;
}) {
  const { t } = useTranslation();
  const player = usePlayer();
  const rowHeight = useTrackRowHeight();
  const currentId = player.queue.items[player.queue.index]?.id;
  const paused = player.status !== 'playing' && player.status !== 'loading';
  const order = useMemo(() => tracks.map((x) => x.id), [tracks]);
  const selection = useSelection(order);
  const picked = useMemo(
    () => tracks.filter((x) => selection.selection.keys.has(x.id)),
    [tracks, selection.selection],
  );
  return (
    <div className="flex flex-col gap-2">
      <SelectionControls selection={selection} tracks={picked} />
      <VirtualList
        items={tracks}
        rowHeight={rowHeight}
        label={t('library.tracks')}
        keyOf={(track) => track.id}
        {...(selection.active
          ? { selectedOf: (track: Track) => selection.selection.keys.has(track.id) }
          : {})}
        renderItem={(track, i) => (
          <TrackRow
            track={track}
            index={i}
            showNumber={showNumber}
            showArt={!showNumber}
            hideAlbumLink={hideAlbumLink}
            playing={track.id === currentId}
            paused={paused}
            onPlay={() => playNow(tracks, i)}
            select={selection.row(track.id)}
          />
        )}
      />
    </div>
  );
}
