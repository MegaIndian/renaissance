/**
 * RNTP's playback service: it keeps the audio session alive in the background and is where the
 * remote controls (lock screen, Control Center, media notification, headphones) are attached to
 * the app's one Player (F25).
 */
import { getPlayer } from './player';
import { attachRemoteControls } from './remote';

export function PlaybackService(): Promise<void> {
  attachRemoteControls(getPlayer());
  return Promise.resolve();
}
