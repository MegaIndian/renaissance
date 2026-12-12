import { createStore } from '@renaissance/core';
import type { Playlist, PlaylistEntry, Track } from '@renaissance/core';

/** Dialogs any screen can open; rendered once by the shell. */
export type Dialog =
  | { kind: 'addToPlaylist'; tracks: Track[] }
  | { kind: 'renamePlaylist'; playlist: Playlist }
  | {
      kind: 'deletePlaylist';
      playlist: Playlist;
      /** The entries as shown, so the undo can make the playlist again. */
      entries?: PlaylistEntry[];
      onDeleted?: () => void;
    }
  | { kind: 'newPlaylist'; tracks?: Track[] }
  /** Tag editing (F19), admins only: one song, album or artist. */
  | { kind: 'editInfo'; target: EditTarget }
  /** Tag editing for every song of an album at once. */
  | { kind: 'editSongs'; albumId: string; title: string };

export interface EditTarget {
  kind: 'song' | 'album' | 'artist';
  id: string;
  /** The name as shown, for the dialog's title. */
  title: string;
}

export const dialogStore = createStore<Dialog | null>(null);

export function openDialog(dialog: Dialog): void {
  dialogStore.set(dialog);
}

export function closeDialog(): void {
  dialogStore.set(null);
}
