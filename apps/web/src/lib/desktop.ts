/**
 * The desktop app's side of the player (lazy chunk, loaded only when `desktopBridge()` finds the
 * shell): the tray and the media keys drive the player, and the tray shows the song and speaks the
 * page's language. The player and i18n come in from the shell's code, so this chunk imports no
 * shell module.
 */
import type { Player } from '@renaissance/core';
import type { i18n as I18n } from 'i18next';

import type {
  DesktopCommand,
  DesktopLabels,
  DesktopNowPlaying,
  RenaissanceDesktop,
} from './desktop-bridge';

export interface DesktopHost {
  player: Player;
  i18n: I18n;
}

export function trayLabels(t: I18n['t']): DesktopLabels {
  return {
    play: t('desktop.tray.play'),
    pause: t('desktop.tray.pause'),
    next: t('desktop.tray.next'),
    previous: t('desktop.tray.previous'),
    show: t('desktop.tray.show'),
    hide: t('desktop.tray.hide'),
    quit: t('desktop.tray.quit'),
    nothingPlaying: t('desktop.tray.nothingPlaying'),
  };
}

export function runCommand(player: Player, command: DesktopCommand): void {
  switch (command) {
    case 'toggle':
      player.toggle();
      return;
    case 'play':
      void player.play();
      return;
    case 'pause':
      player.pause();
      return;
    case 'next':
      player.next();
      return;
    case 'previous':
      player.previous();
      return;
  }
}

function nowPlayingOf(player: Player): DesktopNowPlaying {
  const snapshot = player.snapshot;
  // Read directly: a value import from core here would split core's chunk out of the shell's.
  const track = snapshot.queue.items[snapshot.queue.index];
  return {
    title: track ? track.title || null : null,
    artist: track ? track.artistName || null : null,
    playing: snapshot.status === 'playing' || snapshot.status === 'loading',
  };
}

/** Wires the bridge to the player; returns the undo (tests). */
export function startDesktop(
  bridge: RenaissanceDesktop,
  { player, i18n }: DesktopHost,
): () => void {
  const quiet = (promise: Promise<unknown>): void => void promise.catch(() => undefined);
  const stopCommands = bridge.onCommand((command) => runCommand(player, command));

  let last = '';
  const send = (): void => {
    const now = nowPlayingOf(player);
    const key = JSON.stringify(now);
    if (key === last) return;
    last = key;
    quiet(bridge.setNowPlaying(now));
  };
  send();
  const stopPlayer = player.subscribe(send);

  const sendLabels = (): void => quiet(bridge.setLabels(trayLabels(i18n.t.bind(i18n))));
  sendLabels();
  i18n.on('languageChanged', sendLabels);
  // The `desktop` strings of a newly chosen language arrive after the switch.
  i18n.on('loaded', sendLabels);

  return () => {
    stopCommands();
    stopPlayer();
    i18n.off('languageChanged', sendLabels);
    i18n.off('loaded', sendLabels);
  };
}
