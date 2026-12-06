/**
 * The one 30-second catalogue preview playing across the app. A row's play glyph and an add both
 * use it. Only one sound plays at a time: the player starting stops it (player.ts calls
 * `stopPreview`), and it starting pauses the player (through `onPreviewStart`).
 */
let current: { audio: HTMLAudioElement; stop: () => void } | null = null;
const startListeners = new Set<() => void>();
let volume = 1;

/** The app's volume slider, followed by the sample too (player.ts calls it with every change). */
export function setPreviewVolume(next: number): void {
  volume = next;
  if (current) current.audio.volume = next;
}

/** Runs `fn` whenever a preview starts; returns the unsubscribe. */
export function onPreviewStart(fn: () => void): () => void {
  startListeners.add(fn);
  return () => startListeners.delete(fn);
}

export function stopPreview(): void {
  current?.stop();
}

/** Plays `src` as the preview, stopping any other; `onStop` runs once when it stops or ends. */
export function startPreview(src: string, onStop?: () => void): Promise<boolean> {
  stopPreview();
  for (const fn of startListeners) fn();
  const audio = new Audio(src);
  audio.volume = volume;
  const stop = (): void => {
    audio.pause();
    if (current?.audio === audio) current = null;
    onStop?.();
  };
  current = { audio, stop };
  audio.onended = stop;
  return audio.play().then(
    () => true,
    () => {
      stop();
      return false;
    },
  );
}
