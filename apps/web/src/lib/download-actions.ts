/**
 * Starting a download from a page or a song's menu (F34): loads the manager's chunk, adds the
 * group, and says so with an undo that removes it again. Kept apart from `downloads.ts` so the song
 * menu, which every list of songs carries, loads the manager only when the item is chosen.
 */
import type { Track } from '@renaissance/core';
import type { TFunction } from 'i18next';

import type { DownloadTarget } from './downloads';
import { toast } from './toast';

export function startDownload(
  target: DownloadTarget,
  tracks: readonly Track[],
  t: TFunction,
): void {
  const failed = () => toast(t('download.failedToStart'), { tone: 'danger' });
  const undoFailed = () => toast(t('download.undoFailed'), { tone: 'danger' });
  void (async () => {
    const m = await import('./downloads');
    await m.startDownloads();
    const key = m.keyFor(target.kind, target.id);
    const existed = key !== null && m.hasGroup(key);
    if (!(await m.download(target, tracks))) {
      failed();
      return;
    }
    toast(t('download.started', { name: target.name }), {
      // Undo removes only a group this tap created; asking again for one that was there resumes it.
      ...(key && !existed ? { undo: () => void m.removeDownload(key).catch(undoFailed) } : {}),
    });
  })().catch(failed);
}
