/**
 * Carrying on after a refresh (loaded only when a song was playing as the page was left): plays on
 * now if the browser allows sound, otherwise on the first tap on a plain part of the page.
 */
import type { Player } from '@renaissance/core';

/** A 1-sample silent WAV for the probe (the same as the player's; not imported, so this chunk
 * stays apart from the player's). */
const SILENT_WAV =
  'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==';

function listen(target: EventTarget, type: string, handler: (event: Event) => void): () => void {
  target.addEventListener(type, handler);
  return () => target.removeEventListener(type, handler);
}

/**
 * Whether this page may start sound without a tap. Chrome allows it on a site the person plays
 * music on often; Safari (and every iPhone) does not, so the song waits for the first tap.
 */
function canAutoplay(): Promise<boolean> {
  const nav = navigator as Navigator & { getAutoplayPolicy?: (type: string) => string };
  try {
    if (typeof nav.getAutoplayPolicy === 'function')
      return Promise.resolve(nav.getAutoplayPolicy('mediaelement') === 'allowed');
  } catch {
    /* fall through to the probe */
  }
  return new Promise((resolve) => {
    const probe = new Audio();
    const done = (allowed: boolean): void => {
      clearTimeout(timer);
      probe.pause();
      probe.removeAttribute('src');
      resolve(allowed);
    };
    const timer = setTimeout(() => done(false), 2000);
    try {
      probe.src = SILENT_WAV;
      const started = probe.play();
      if (started && typeof started.then === 'function')
        started.then(
          () => done(true),
          () => done(false),
        );
      else done(true);
    } catch {
      done(false);
    }
  });
}

const INTERACTIVE = 'button, a, input, select, textarea, label, [role="button"], [role="slider"]';

/**
 * The song was playing before the refresh: play it again from where it was, now if the browser
 * allows sound, otherwise on the first tap or key on a plain part of the page. A tap on a control
 * (Play, a song row, a sample, a link) is the user choosing something else: it ends the wait.
 */
export function startResume(
  p: Player,
  state: { isPending: () => boolean; setPending: (pending: boolean) => void },
): () => void {
  const gestureCleanups: Array<() => void> = [];
  const unlisten = (): void => {
    while (gestureCleanups.length) gestureCleanups.pop()?.();
  };
  // Watching one try to see whether the browser let it play.
  let watch: (() => void) | null = null;
  const stop = (): void => {
    state.setPending(false);
    unlisten();
    watch?.();
    watch = null;
  };
  // Where the last touch began: a touch that moved was a scroll, which a browser does not take as
  // leave to play.
  let touchStart: { x: number; y: number } | null = null;
  // Tries the browser refused: the player then sits in 'error' until the next one.
  let refused = 0;
  const arm = (): void => {
    const onGesture = (event: Event): void => {
      if (!state.isPending()) {
        stop();
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(INTERACTIVE)) {
        // A key or touch on a control is followed by its click, which ends the wait.
        if (event.type === 'click') stop();
        return;
      }
      if (event.type === 'keyup' && (event as KeyboardEvent).key === 'Escape') return;
      if (event.type === 'touchend') {
        const touch = (event as TouchEvent).changedTouches?.[0];
        if (
          touch &&
          touchStart &&
          Math.hypot(touch.clientX - touchStart.x, touch.clientY - touchStart.y) > 10
        )
          return;
      }
      playIfStillPaused();
    };
    gestureCleanups.push(
      listen(document, 'touchstart', (event: Event) => {
        const touch = (event as TouchEvent).touches?.[0];
        touchStart = touch ? { x: touch.clientX, y: touch.clientY } : null;
      }),
    );
    for (const type of ['click', 'keyup', 'touchend'])
      gestureCleanups.push(listen(document, type, onGesture));
  };
  const playIfStillPaused = (): void => {
    const wanted = state.isPending();
    unlisten();
    const status = p.snapshot.status;
    if (!wanted || !(status === 'paused' || (refused > 0 && status === 'error'))) {
      stop();
      return;
    }
    // The browser may still say no (a gesture it does not count): then wait for the next one.
    watch?.();
    watch = p.subscribe((snapshot) => {
      if (snapshot.status === 'loading') return;
      watch?.();
      watch = null;
      // Only the browser asking for a gesture is worth another tap; a broken song is not, and three
      // refusals are enough.
      if (snapshot.status === 'error' && wantsGesture(snapshot.error) && refused < 3) {
        refused += 1;
        state.setPending(true);
        arm();
      } else stop();
    });
    void p.play();
  };
  void canAutoplay().then((allowed) => {
    if (!state.isPending()) return; // the user already played or chose something
    if (allowed) playIfStillPaused();
    else arm();
  });
  return stop;
}

/** The browser's "play only after a tap" refusal (Chrome, Safari, Firefox wording), not a broken song. */
function wantsGesture(error: string | null | undefined): boolean {
  return /not allowed|interact|gesture/i.test(error ?? '');
}
