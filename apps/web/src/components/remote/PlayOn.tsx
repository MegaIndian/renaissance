import { formatDuration } from '@renaissance/core';
import type { RemoteState } from '@renaissance/core/remote-sessions';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { useIsDesktop } from '../../lib/media';
import { useMode } from '../../lib/mode';
import { failed, playOn, rejoin, release, remoteControl, startRemote } from '../../lib/remote';
import { toast } from '../../lib/toast';
import { Artwork, colorIndex } from '../Artwork';
import { Button } from '../Button';
import { Icon } from '../Icon';
import { Menu } from '../Menu';
import { focusRing } from '../focus';

/**
 * Play on another Jellyfin app (F57, ADR 0030): the player bar's "Play on…" button and, once a
 * session is picked, the bar that controls it. One lazy chunk with the `remote` strings.
 */

const empty: RemoteState = {
  mode: 'idle',
  target: null,
  session: null,
  observedAt: 0,
  sessions: [],
  listed: false,
  sentFrom: -1,
};
const noop = (): (() => void) => () => undefined;

function useRemote(): RemoteState {
  const control = remoteControl();
  return useSyncExternalStore(
    control ? control.store.subscribe : noop,
    () => control?.store.get() ?? empty,
    () => empty,
  );
}

/**
 * "Play on another device": the user's controllable Jellyfin sessions by device name, with the app
 * and what it plays under each. Simple mode shows the button only while there is one to pick.
 */
export function PlayOnButton() {
  const { t } = useTranslation();
  const mode = useMode();
  const state = useRemote();
  useEffect(() => startRemote(), []);
  if (mode === 'simple' && !state.sessions.length) return null;
  const items = state.sessions.length
    ? state.sessions.map((s) => ({
        key: s.id,
        label: s.deviceName,
        hint: [s.client, s.nowPlaying?.title].filter(Boolean).join(' · ') || undefined,
        onSelect: () => {
          playOn(s).then(
            () =>
              toast(t('remote.playingOn', { device: s.deviceName }), {
                undo: () => void release(true),
              }),
            () => failed(s.deviceName),
          );
        },
      }))
    : [{ key: 'none', label: t('remote.none'), disabled: true, onSelect: () => undefined }];
  return (
    <div
      onPointerDownCapture={() =>
        void remoteControl()
          ?.refresh()
          .catch(() => undefined)
      }
      onKeyDownCapture={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          void remoteControl()
            ?.refresh()
            .catch(() => undefined);
        }
      }}
    >
      <Menu label={t('remote.playOn')} icon="devices" items={items} placement="above" />
    </div>
  );
}

/** How long a slider rests before its value is sent: a drag sends once, not once per step. */
export const SETTLE_MS = 250;

/**
 * A slider's value while it moves, sent once it rests (`SETTLE_MS`). The slider shows the value
 * held here until then, and the remote state after.
 */
function useSettled(commit: (value: number) => void): [number | null, (value: number) => void] {
  const [held, setHeld] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(commit);
  useEffect(() => {
    latest.current = commit;
  });
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const move = (value: number): void => {
    setHeld(value);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setHeld(null);
      latest.current(value);
    }, SETTLE_MS);
  };
  return [held, move];
}

/** Re-render once a second while the other app plays, so the time moves. */
function useTick(on: boolean): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [on]);
}

/**
 * The bar while another app plays: its song, "On <device>" (or that it stopped answering), previous,
 * play or pause, next, the scrubber and volume on wide screens, Play here, and a close that stops
 * controlling and leaves the other app playing.
 */
export function RemoteBar() {
  const { t } = useTranslation();
  const desktop = useIsDesktop();
  const mode = useMode();
  const state = useRemote();
  const control = remoteControl();
  const session = state.session;
  const device = state.target?.deviceName ?? '';
  const playing = !!session && !session.paused && !!session.nowPlaying;
  useTick(playing && state.mode === 'remote');
  const item = session?.nowPlaying ?? null;
  const position = control?.position() ?? 0;
  const duration = item?.duration ?? 0;
  const lost = state.mode === 'lost';
  const wideFrom = mode === 'simple' ? 'xl' : 'lg';
  const send = (command: Parameters<NonNullable<typeof control>['send']>[0]) => {
    control?.send(command).catch(() => failed(device));
  };
  const [seeking, seek] = useSettled((position) => send({ type: 'seek', position }));
  const [leveling, level] = useSettled((volume) => send({ type: 'volume', volume: volume / 100 }));
  const canLevel = !!session && session.volume !== null && session.commands.includes('SetVolume');
  const caption = lost
    ? t('remote.lost', { device })
    : [t('remote.onDevice', { device }), item?.artist].filter(Boolean).join(' · ');
  const control9 = `grid size-9 shrink-0 place-items-center rounded-pill text-foreground disabled:text-muted-foreground ${focusRing}`;
  const pct = duration > 0 ? Math.min(100, (position / duration) * 100) : 0;
  const max = Math.max(1, Math.round(duration));
  const value = Math.min(max, Math.round(seeking ?? position));
  return (
    <footer
      aria-label={t('remote.playingOn', { device })}
      className="flex flex-col border-t border-border bg-card text-body"
    >
      <div className="flex items-center gap-3 px-3 py-2 md:px-4">
        <span className="flex min-w-0 flex-1 items-center gap-3 md:w-44 md:flex-none lg:w-56 xl:w-64">
          <Artwork
            imageId={item?.imageId ?? undefined}
            label={item?.title || t('remote.nothing')}
            index={colorIndex(item?.id ?? device)}
            size="xs"
          />
          <span className="flex min-w-0 flex-col">
            <span className="truncate font-medium text-foreground">
              {item?.title || t('remote.nothing')}
            </span>
            <span
              className={`truncate text-caption ${lost ? 'text-danger' : 'text-muted-foreground'}`}
            >
              {caption}
            </span>
          </span>
        </span>
        <div className="flex min-w-0 flex-1 flex-col items-center gap-1">
          <div className="flex flex-nowrap items-center justify-center gap-2 sm:gap-3">
            <button
              type="button"
              aria-label={t('player.previous')}
              disabled={lost}
              onClick={() => send({ type: 'previous' })}
              className={`hidden sm:grid ${control9}`}
            >
              <Icon name="previous" className="size-4" />
            </button>
            <button
              type="button"
              aria-label={playing ? t('player.pause') : t('player.play')}
              disabled={lost}
              onClick={() => send({ type: playing ? 'pause' : 'unpause' })}
              className={`grid size-9 shrink-0 place-items-center rounded-pill ${focusRing} ${
                lost ? 'bg-muted text-muted-foreground' : 'bg-primary text-primary-foreground'
              }`}
            >
              <Icon name={playing ? 'pause' : 'play'} className="size-4" />
            </button>
            <button
              type="button"
              aria-label={t('player.next')}
              disabled={lost}
              onClick={() => send({ type: 'next' })}
              className={control9}
            >
              <Icon name="next" className="size-4" />
            </button>
          </div>
          {desktop ? (
            <div className="flex w-full max-w-xl items-center gap-2">
              <span
                className={`${wideFrom === 'xl' ? 'hidden xl:inline' : 'hidden lg:inline'} w-10 shrink-0 text-right font-mono text-caption text-muted-foreground`}
              >
                {formatDuration(value)}
              </span>
              <input
                type="range"
                min={0}
                max={max}
                step={1}
                value={value}
                disabled={lost || !item}
                aria-label={t('player.seek')}
                aria-valuetext={`${formatDuration(value)} / ${formatDuration(max)}`}
                onChange={(event) => seek(Number(event.target.value))}
                className={`h-6 min-w-0 flex-1 accent-primary ${focusRing}`}
              />
              <span
                className={`${wideFrom === 'xl' ? 'hidden xl:inline' : 'hidden lg:inline'} w-10 shrink-0 font-mono text-caption text-muted-foreground`}
              >
                -{formatDuration(Math.max(0, max - value))}
              </span>
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-nowrap items-center gap-1">
          {desktop && canLevel ? (
            <div
              className={`${wideFrom === 'xl' ? 'hidden xl:flex' : 'hidden lg:flex'} items-center gap-2`}
            >
              <Icon name="volume" className="size-4 text-muted-foreground" />
              <input
                type="range"
                min={0}
                max={100}
                step={1}
                value={leveling ?? Math.round((session?.volume ?? 0) * 100)}
                disabled={lost}
                aria-label={t('player.volume')}
                onChange={(event) => level(Number(event.target.value))}
                className={`h-6 w-24 accent-primary ${focusRing}`}
              />
            </div>
          ) : null}
          <Button
            tone="secondary"
            className="shrink-0"
            onClick={() => {
              const target = state.target ? { ...state.target } : null;
              release(true).then(
                () =>
                  toast(t('remote.playingHere'), {
                    ...(target
                      ? {
                          undo: () => {
                            const back = remoteControl()?.state.sessions.find(
                              (s) => s.id === target.id,
                            );
                            if (back) void playOn(back).catch(() => undefined);
                          },
                        }
                      : {}),
                  }),
                () => failed(device),
              );
            }}
          >
            {t('remote.playHere')}
          </Button>
          <button
            type="button"
            aria-label={t('remote.stop', { device })}
            onClick={() => {
              const id = state.target?.id;
              void release(false).then(() =>
                toast(t('remote.stopped', { device }), {
                  ...(id ? { undo: () => void rejoin(id) } : {}),
                }),
              );
            }}
            className={`hidden size-8 shrink-0 place-items-center rounded-pill text-muted-foreground hover:text-foreground sm:grid ${focusRing}`}
          >
            <Icon name="close" className="size-4" />
          </button>
        </div>
      </div>
      <div aria-hidden className="h-0.5 w-full bg-muted">
        <div className="h-full bg-info" style={{ width: `${pct}%` }} />
      </div>
    </footer>
  );
}
