/**
 * The floating mini player (Sahil, 2026-12-06: "the add button floating ... over whatever I'm working
 * on, like a picture in picture"). Chrome and Edge on a computer can open a small always-on-top
 * window (Document Picture-in-Picture) that stays above every other app; FloatPanel renders the
 * sample (or the song) into it with play, next and Add, so a sample can be kept without coming back
 * to the tab. Same page, same stores: the window is a React portal, nothing is copied or synced but
 * the styles and the theme. Safari and phones have no such window, so the button is not shown there.
 */
import { createStore } from '@renaissance/core';

interface DocumentPictureInPicture {
  requestWindow(options?: { width?: number; height?: number }): Promise<Window>;
  window: Window | null;
}

declare global {
  interface Window {
    documentPictureInPicture?: DocumentPictureInPicture;
  }
}

/** The open floating window, or null. */
export const floatStore = createStore<Window | null>(null);

export function floatSupported(): boolean {
  return typeof window !== 'undefined' && !!window.documentPictureInPicture;
}

/**
 * Opens the floating window (from a click: the browser allows it only then); a second call brings
 * the open one back. Resolves false where there is no such window or the browser refused.
 */
export async function openFloat(): Promise<boolean> {
  const api = window.documentPictureInPicture;
  if (!api) return false;
  const open = floatStore.get();
  if (open && !open.closed) {
    open.focus();
    return true;
  }
  let pip: Window;
  try {
    pip = await api.requestWindow({ width: 400, height: 132 });
  } catch {
    return false;
  }
  // The styling code loads only now, so the shell stays small (it runs once the window is open).
  const { dressWindow } = await import('./float-setup');
  const stop = dressWindow(pip);
  pip.addEventListener('pagehide', () => {
    stop();
    if (floatStore.get() === pip) floatStore.set(null);
  });
  floatStore.set(pip);
  return true;
}

export function closeFloat(): void {
  floatStore.get()?.close();
  floatStore.set(null);
}
