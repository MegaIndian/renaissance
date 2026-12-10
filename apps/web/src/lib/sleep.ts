/**
 * The sleep timer on web (F28): one `SleepTimer` from core over the page's Player, made on first use
 * from the now-playing or queue screen (so the shell never loads it) and kept while the page lives.
 * Setting and cancelling say what they did and can be undone; the pause it makes says so too.
 */
import { formatCountdown, SleepTimer } from '@renaissance/core';
import type { Player, SleepMode, SleepTimerState } from '@renaissance/core';

import { i18n } from './i18n';
import { getPlayer } from './player';
import { toast } from './toast';
import { useStoreValue } from './useStore';

let timer: SleepTimer | null = null;
let owner: Player | null = null;

/** The page's timer, bound to the page's Player (a new Player, as in tests, gets a new timer). */
export function getSleepTimer(): SleepTimer {
  const player = getPlayer();
  if (!timer || owner !== player) {
    timer?.destroy();
    owner = player;
    timer = new SleepTimer(player, { onFired: () => toast(i18n.t('sleep.fired')) });
  }
  return timer;
}

export function useSleepTimer(): SleepTimerState {
  return useStoreValue(getSleepTimer().store);
}

/** What puts this state back: the same choice, with a minutes timer's time left kept. */
function restorer(state: SleepTimerState): () => void {
  const { mode, remainingMs } = state;
  if (!mode) return () => getSleepTimer().cancel();
  const again: SleepMode =
    mode.kind === 'minutes' ? { kind: 'minutes', minutes: remainingMs / 60_000 } : mode;
  return () => getSleepTimer().start(again);
}

export function setSleepTimer(mode: SleepMode): void {
  const t = getSleepTimer();
  const undo = restorer(t.state);
  t.start(mode);
  toast(i18n.t('sleep.stopsIn', { time: formatCountdown(t.state.remainingMs) }), { undo });
}

export function cancelSleepTimer(): void {
  const t = getSleepTimer();
  if (!t.state.mode) return;
  const undo = restorer(t.state);
  t.cancel();
  toast(i18n.t('sleep.off'), { undo });
}
