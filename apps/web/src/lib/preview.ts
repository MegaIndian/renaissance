/**
 * The one 30-second catalogue preview playing across the app. A row's play glyph and an add both
 * use it, and the full song taking over (Ready) stops it.
 */
let current: { audio: HTMLAudioElement; stop: () => void } | null = null;

export function stopPreview(): void {
  current?.stop();
}

/** Plays `src` as the preview, stopping any other; `onStop` runs once when it stops or ends. */
export function startPreview(src: string, onStop?: () => void): Promise<boolean> {
  stopPreview();
  const audio = new Audio(src);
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
