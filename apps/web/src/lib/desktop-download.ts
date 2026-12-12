/**
 * "Download this song" in the desktop app (lazy chunk): the original file from the server, saved by
 * the shell into the folder the user chose. The session and the toast come in from the shell's code.
 */
import type { ServerAdapter, Session, Track } from '@renaissance/core';
import type { TFunction } from 'i18next';

import type { RenaissanceDesktop } from './desktop-bridge';

export interface DownloadHost {
  t: TFunction;
  session: () => { adapter: ServerAdapter | null; session: Session | null };
  toast: (
    message: string,
    options?: { undo?: () => void; tone?: 'info' | 'danger'; durationMs?: number },
  ) => void;
}

/** "Artist - Title.ext"; the shell cleans it and prefers the server's own extension. */
export function fileNameFor(track: Track): string {
  const title = track.title.trim() || track.id;
  const artist = track.artistName.trim();
  const base = artist ? `${artist} - ${title}` : title;
  const ext = track.container?.split(',')[0]?.trim();
  return ext && /^[a-z0-9]{1,5}$/i.test(ext) ? `${base}.${ext}` : base;
}

export async function downloadSong(
  bridge: RenaissanceDesktop,
  track: Track,
  { t, session: current, toast }: DownloadHost,
): Promise<void> {
  const { adapter, session } = current();
  if (!adapter || !session) return;
  const title = track.title || t('desktop.thisSong');
  toast(t('desktop.saving', { title }), { durationMs: 60_000 });
  let saved;
  try {
    saved = await bridge.saveFile({
      url: adapter.downloadUrl(session, track),
      fileName: fileNameFor(track),
    });
  } catch {
    toast(t('desktop.saveFailed', { title }), { tone: 'danger' });
    return;
  }
  if (!saved) {
    toast(t('desktop.saveCancelled'));
    return;
  }
  const { path, name } = saved;
  toast(t('desktop.saved', { name }), {
    undo: () => {
      bridge.deleteSavedFile(path).then(
        () => toast(t('desktop.removed', { name })),
        () => toast(t('desktop.removeFailed', { name }), { tone: 'danger' }),
      );
    },
  });
}
