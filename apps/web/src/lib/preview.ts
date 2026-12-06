/**
 * The one 30-second catalogue sample playing across the app. A row's play glyph, an add and the
 * bottom bar all use it. Only one sound plays at a time: the player starting stops the sample
 * (player.ts calls `stopPreview`), and a sample starting pauses the player (`onPreviewStart`).
 *
 * A sample started from a list (Discover, the search page) knows its list: the bottom bar shows
 * it with pause, previous and next, and when it ends the next sample in the list starts.
 */
import { createStore } from '@renaissance/core';
import type { CatalogueSong } from '@renaissance/core';

export interface SampleState {
  /** The song whose sample is loaded; null when none is. */
  song: CatalogueSong | null;
  playing: boolean;
  /** Seconds into the sample, and its length (30 s for Deezer's). */
  position: number;
  duration: number;
  /** The songs the sample was started from, in order; next and previous move through them. */
  list: readonly CatalogueSong[];
}

const idle: SampleState = { song: null, playing: false, position: 0, duration: 0, list: [] };
export const sampleStore = createStore<SampleState>(idle);

let current: { audio: HTMLAudioElement; stop: () => void } | null = null;
const startListeners = new Set<() => void>();
let volume = 1;

/** The app's volume slider, followed by the sample too (player.ts calls it with every change). */
export function setPreviewVolume(next: number): void {
  volume = next;
  if (current) current.audio.volume = next;
}

/** Runs `fn` whenever a sample starts or resumes; returns the unsubscribe. */
export function onPreviewStart(fn: () => void): () => void {
  startListeners.add(fn);
  return () => startListeners.delete(fn);
}

/** Stops the sample and clears the bottom bar's sample. */
export function stopPreview(): void {
  current?.stop();
  if (sampleStore.get().song) sampleStore.set(idle);
}

function playable(list: readonly CatalogueSong[]): CatalogueSong[] {
  return list.filter((s) => !!s.preview);
}

/** Plays `src` as the sample, stopping any other; `onStop` runs once when it stops or ends. */
export function startPreview(
  src: string,
  onStop?: () => void,
  meta?: { song: CatalogueSong; list?: readonly CatalogueSong[] },
): Promise<boolean> {
  current?.stop();
  for (const fn of startListeners) fn();
  const audio = new Audio(src);
  audio.volume = volume;
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    audio.pause();
    if (current?.audio === audio) current = null;
    onStop?.();
  };
  current = { audio, stop };
  sampleStore.set({
    song: meta?.song ?? null,
    playing: true,
    position: 0,
    duration: 30,
    list: meta ? playable(meta.list ?? [meta.song]) : [],
  });
  const mine = (): boolean => current?.audio === audio;
  audio.ontimeupdate = () => {
    if (mine())
      sampleStore.set((s) => ({
        ...s,
        position: audio.currentTime,
        duration:
          Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : s.duration,
      }));
  };
  audio.onpause = () => {
    if (mine() && !audio.ended) sampleStore.set((s) => ({ ...s, playing: false }));
  };
  audio.onplay = () => {
    if (mine()) sampleStore.set((s) => ({ ...s, playing: true }));
  };
  audio.onended = () => {
    const wasMine = mine();
    stop();
    // A sample from a list goes on to the next one, like a radio of the list.
    if (wasMine && !nextSample()) sampleStore.set(idle);
  };
  return audio.play().then(
    () => true,
    () => {
      stop();
      if (!current) sampleStore.set(idle);
      return false;
    },
  );
}

/** Plays a song's sample with its list, so the bottom bar can pause it and move through the list. */
export function playSample(song: CatalogueSong, list?: readonly CatalogueSong[]): Promise<boolean> {
  if (!song.preview) return Promise.resolve(false);
  return startPreview(song.preview, undefined, { song, list: list ?? [song] });
}

/** Pause and resume from the bottom bar; a resume pauses the player like a fresh start. */
export function toggleSample(): void {
  if (!current) return;
  const { audio } = current;
  if (audio.paused) {
    for (const fn of startListeners) fn();
    void audio.play().catch(() => undefined);
  } else audio.pause();
}

function step(by: 1 | -1): boolean {
  const { song, list } = sampleStore.get();
  if (!song) return false;
  const at = list.findIndex((s) => s.id === song.id);
  const next = list[at + by];
  if (at === -1 || !next) return false;
  void playSample(next, list);
  return true;
}

/** The next sample in the list; false when this was the last. */
export function nextSample(): boolean {
  return step(1);
}

/** The previous sample, or this one from the start when it has played for more than 3 s. */
export function previousSample(): void {
  const { song, list, position } = sampleStore.get();
  if (!song) return;
  if (position > 3 || !step(-1)) void playSample(song, list);
}
