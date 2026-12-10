/**
 * Settings, Playback: the remembered-volume switch (F67). Off forgets the saved level, so the next
 * visit starts at full volume; on keeps the level playing now. Loaded with the Settings chunk only;
 * player.ts reads the setting when it loads and saves the volume.
 */
import { debug } from './log';
import { VOLUME_KEY, getPlayer, saveVolume } from './player';
import { updateSettings } from './settings';

export function setRememberVolume(remember: boolean): void {
  updateSettings({ rememberVolume: remember });
  if (remember) {
    saveVolume(getPlayer().snapshot.volume);
    return;
  }
  try {
    localStorage.removeItem(VOLUME_KEY);
  } catch (error) {
    debug('volume forget failed', error);
  }
}
