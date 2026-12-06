import { HubClientError, normalize } from '@renaissance/core';
import type { CatalogueSearch, LibraryIndex } from '@renaissance/core';
import { useEffect, useState } from 'react';

import { hubAnswered, hubStore, lateCatalogueStore } from './hub';
import { libraryStore } from './library';
import { useStoreValue } from './useStore';

/** How long the typing must pause before the catalogue is asked (F61: rows in under 300 ms). */
export const TYPEAHEAD_DEBOUNCE_MS = 80;
export const TYPEAHEAD_MIN_CHARS = 2;

/** The same words whatever the case, accents and spacing: "Halo  Beyoncé" and "halo beyonce". */
/**
 * Marks the rows already in the library from this browser's own copy of it (speed pass,
 * 2026-12-05): the hub then skips its Jellyfin lookups, which were most of a cached answer's time.
 * A song is the library's when the title matches and the library's artist names the row's first
 * artist word, as the hub matched it.
 */
export function markLibrary(answer: CatalogueSearch, index: LibraryIndex): CatalogueSearch {
  const firstWord = (artist: string) => normalize(artist).split(' ')[0] ?? '';
  const songs = answer.songs.map((song) => {
    if (song.libraryId) return song;
    const title = normalize(song.title);
    const word = firstWord(song.artist);
    const hit = index
      .search(song.title, 20)
      .tracks.find(
        (t) => normalize(t.title) === title && !!word && normalize(t.artistName).includes(word),
      );
    return hit ? { ...song, libraryId: hit.id } : song;
  });
  const albums = answer.albums.map((album) => {
    if (album.libraryId) return album;
    const title = normalize(album.title);
    const hit = index.search(album.title, 20).albums.find((a) => normalize(a.title) === title);
    return hit ? { ...album, libraryId: hit.id } : album;
  });
  // Library songs first, as the hub ordered them.
  songs.sort((a, b) => Number(!!b.libraryId) - Number(!!a.libraryId));
  return { ...answer, songs, albums };
}

export function sameWords(a: string, b: string): boolean {
  return normalize(a) === normalize(b);
}

/**
 * The catalogue rows for the words in the box: asked once typing pauses, older answers dropped,
 * the rows already shown kept when the hub says it is busy (503) so they do not flicker away.
 * `full` waits for MusicBrainz (the search page behind Enter) instead of answering at once.
 */
export function useCatalogue(
  words: string,
  options: { full?: boolean; debounceMs?: number } = {},
): { result: CatalogueSearch | null; loading: boolean; failed: boolean } {
  const { client } = useStoreValue(hubStore);
  const late = useStoreValue(lateCatalogueStore);
  const [result, setResult] = useState<CatalogueSearch | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const q = words.trim();
  const full = options.full ?? false;
  const debounceMs = options.debounceMs ?? (full ? 0 : TYPEAHEAD_DEBOUNCE_MS);

  useEffect(() => {
    if (!client || q.length < TYPEAHEAD_MIN_CHARS) {
      setResult(null);
      setLoading(false);
      setFailed(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    const timer = setTimeout(() => {
      client.catalogueSearch(q, controller.signal, { full, marks: false }).then(
        (answer) => {
          if (controller.signal.aborted) return;
          hubAnswered();
          setResult(markLibrary(answer, libraryStore.get().index));
          setFailed(false);
          setLoading(false);
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          setLoading(false);
          // Busy or superseded: the rows already shown stay, the next letters ask again.
          if (error instanceof HubClientError && error.status === 503) return;
          setResult(null);
          setFailed(true);
        },
      );
    }, debounceMs);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [client, q, full, debounceMs]);

  // The full answer the typeahead could not wait for replaces the rows while the box still holds
  // the words it answers (design AH).
  useEffect(() => {
    if (late && !full && sameWords(late.query, q))
      setResult(markLibrary(late, libraryStore.get().index));
  }, [late, q, full]);

  return { result: q.length >= TYPEAHEAD_MIN_CHARS ? result : null, loading, failed };
}
