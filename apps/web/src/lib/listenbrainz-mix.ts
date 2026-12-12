/**
 * "From ListenBrainz" (F49) for the Home row and its page: the profile's mix from the hub, keyed per
 * user like every server read, its library songs as the cache's tracks, and the rest as catalogue
 * rows that request through the same path as the search page.
 */
import { listenBrainzMixClient } from '@renaissance/core/listenbrainz-mix';
import type { LbMixAnswer, LbMixSong } from '@renaissance/core/listenbrainz-mix';
import type { Track } from '@renaissance/core';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { hubStore } from './hub';
import type { CatalogueRow } from './hub';
import { libraryStore } from './library';
import { queryKeys } from './queries';
import { useStoreSlice, useStoreValue } from './useStore';

/** The hub keeps the mix a day; the page asks again after an hour at most. */
const STALE_MS = 60 * 60_000;

export function useListenBrainzMix() {
  const { client, status, userId } = useStoreValue(hubStore);
  return useQuery<LbMixAnswer>({
    queryKey: [...queryKeys.listenBrainzMix(), userId ?? ''],
    queryFn: () => listenBrainzMixClient(client!).mix(userId!),
    enabled: status === 'ready' && client !== null && userId !== null,
    staleTime: STALE_MS,
    retry: 1,
  });
}

/** The mix's library songs as the cache's tracks, in mix order; a song the cache lacks is left out. */
export function useMixTracks(songs: readonly LbMixSong[] | undefined): Track[] {
  const tracks = useStoreSlice(libraryStore, (s) => s.snapshot.tracks);
  return useMemo(() => {
    if (!songs?.length) return [];
    const byId = new Map(tracks.map((t) => [t.id, t]));
    const out: Track[] = [];
    for (const song of songs) {
      const track = song.libraryId ? byId.get(song.libraryId) : undefined;
      if (track) out.push(track);
    }
    return out;
  }, [songs, tracks]);
}

/** A song the library lacks, as the catalogue row the search page would show for it. */
export function missingRow(song: LbMixSong): CatalogueRow {
  return {
    kind: 'song',
    item: {
      id: song.recordingId ? `mb:recording:${song.recordingId}` : `lb:${song.artist}|${song.title}`,
      title: song.title,
      artist: song.artist,
      ...(song.recordingId ? { recordingId: song.recordingId } : {}),
      ...(song.album ? { album: song.album } : {}),
      ...(song.duration !== undefined ? { duration: song.duration } : {}),
      ...(song.art ? { art: song.art } : {}),
    },
  };
}
