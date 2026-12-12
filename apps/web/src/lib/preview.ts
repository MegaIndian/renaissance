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

import { plainUrl, reportError } from './errors';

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

let hubBase: string | null = null;

/** hub.ts hands over the hub's address once signed in: fresh preview links come from it. */
export function setPreviewHub(url: string | null): void {
  hubBase = url;
}

/** When a Deezer preview link stops working (`hdnea=exp=<seconds>`), in ms; undefined if it does not say. */
export function previewExpiry(url: string): number | undefined {
  const match = /exp=(\d{9,})/.exec(url);
  return match ? Number(match[1]) * 1000 : undefined;
}

function hubPreview(song: CatalogueSong): string | null {
  const id = /^dz:track:(\d+)$/.exec(song.id)?.[1];
  return id && hubBase ? `${hubBase}/preview/${id}` : null;
}

/**
 * The link to play for a song's sample. Deezer's links expire 15 minutes after they are issued,
 * and Discover and search answers are kept for hours, so a link with under a minute left (or
 * already gone) is swapped for the hub's `/preview/<id>`, which redirects to a fresh one.
 */
export function previewUrl(song: CatalogueSong, now = Date.now()): string | undefined {
  if (!song.preview) return undefined;
  const expiry = previewExpiry(song.preview);
  if (expiry !== undefined && expiry - now < 60_000) return hubPreview(song) ?? song.preview;
  return song.preview;
}

function playable(list: readonly CatalogueSong[]): CatalogueSong[] {
  return list.filter((s) => !!s.preview);
}

/** One sample loading ahead (the Discover deck's next card), handed to `startPreview` for its link. */
let preloaded: { src: string; audio: HTMLAudioElement } | null = null;

/** Starts loading a song's sample, so playing it next starts at once; replaces any earlier one. */
export function preloadPreview(song: CatalogueSong): void {
  const src = previewUrl(song);
  if (!src || preloaded?.src === src) return;
  preloaded?.audio.removeAttribute('src');
  const audio = new Audio();
  audio.preload = 'auto';
  audio.src = src;
  preloaded = { src, audio };
}

/** The preloaded element for `src`, if that is the one loading; otherwise a new one. */
function audioFor(src: string): HTMLAudioElement {
  if (preloaded?.src === src) {
    const { audio } = preloaded;
    preloaded = null;
    return audio;
  }
  return new Audio(src);
}

/** Plays `src` as the sample, stopping any other; `onStop` runs once when it stops or ends. */
export function startPreview(
  src: string,
  onStop?: () => void,
  meta?: { song: CatalogueSong; list?: readonly CatalogueSong[] },
): Promise<boolean> {
  current?.stop();
  for (const fn of startListeners) fn();
  const audio = audioFor(src);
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
    (error: unknown) => {
      // Another sample took over, or a pause came before the sound: nothing failed.
      if (!mine() || (error instanceof DOMException && error.name === 'AbortError')) return true;
      const wasMine = true;
      stop();
      if (!current) sampleStore.set(idle);
      // A link that died anyway (Deezer cut it early, a clock off by minutes): once more through
      // the hub's fresh link before giving up.
      const song = meta?.song;
      const retry = song && wasMine ? hubPreview(song) : null;
      if (
        retry &&
        retry !== src &&
        !(error instanceof DOMException && error.name === 'NotAllowedError')
      )
        return startPreview(retry, onStop, meta);
      reportError(
        'sample',
        'a sample would not play',
        {
          song: song ? `${song.title} — ${song.artist}` : undefined,
          id: song?.id,
          url: plainUrl(src),
          audio: audio.error ? `media error ${audio.error.code}` : undefined,
        },
        error,
      );
      return false;
    },
  );
}

/** Plays a song's sample with its list, so the bottom bar can pause it and move through the list. */
export function playSample(song: CatalogueSong, list?: readonly CatalogueSong[]): Promise<boolean> {
  const src = previewUrl(song);
  if (!src) return Promise.resolve(false);
  return startPreview(src, undefined, { song, list: list ?? [song] });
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
