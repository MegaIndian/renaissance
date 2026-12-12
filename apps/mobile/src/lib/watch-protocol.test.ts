import * as Q from '@renaissance/core';
import type { PlayerSnapshot } from '@renaissance/core';
import { colors } from '@renaissance/design';
import { readFileSync } from 'fs';
import { join } from 'path';

import { track } from '@/test/fixtures';

import {
  applyWatchCommand,
  parseWatchCommand,
  shouldSendWatchState,
  toWatchState,
} from './watch-protocol';
import type { WatchCommandTarget, WatchState } from './watch-protocol';

/** The same fixtures the watch's Swift tests read (watch-tests/Tests/WatchRemoteTests). */
const fixtures = JSON.parse(
  readFileSync(join(__dirname, '../../watch-tests/Tests/WatchRemoteTests/protocol.json'), 'utf8'),
) as {
  commands: { name: string; message: Record<string, unknown> }[];
  state: Record<string, unknown>;
  nothingPlaying: Record<string, unknown>;
};

const AT = fixtures.state.at as number;

function snapshot(extra: Partial<PlayerSnapshot> = {}): PlayerSnapshot {
  const queue = Q.replace(
    Q.emptyQueue,
    [track('t0'), track('t1', { title: 'Song One', artistName: 'Artist A' }), track('t2')],
    1,
  );
  return {
    queue,
    status: 'playing',
    position: 30,
    duration: 200,
    volume: 0.8,
    method: null,
    quality: null,
    error: null,
    ...extra,
  };
}

const options = {
  now: AT,
  artworkUrl: () => 'https://demo.test/Items/al1/Images/Primary?maxWidth=240',
  title: (t: { title: string }) => t.title,
  artist: (t: { artistName: string }) => t.artistName,
  liked: () => false,
  ack: 0,
};

describe('watch protocol: commands from the watch', () => {
  it('reads every command in the shared fixtures as itself', () => {
    expect(fixtures.commands.map((c) => c.name).sort()).toEqual(
      ['like', 'next', 'pause', 'play', 'previous', 'volume'].sort(),
    );
    for (const { message } of fixtures.commands) {
      expect(parseWatchCommand(message)).toEqual(message);
    }
  });

  it('drops other versions, unknown commands and bad values', () => {
    expect(parseWatchCommand({ v: 2, command: 'play' })).toBeNull();
    expect(parseWatchCommand({ v: 1, command: 'shuffle' })).toBeNull();
    expect(parseWatchCommand({ v: 1, command: 'volume', value: 'loud' })).toBeNull();
    expect(parseWatchCommand({ v: 1, command: 'volume', value: Number.NaN })).toBeNull();
    expect(parseWatchCommand({ v: 1, command: 'like', value: true })).toBeNull();
    expect(parseWatchCommand({ v: 1, command: 'state' })).toBeNull();
    expect(parseWatchCommand({ v: 1, command: 'play' })).toBeNull();
    expect(parseWatchCommand({ v: 1, id: -1, command: 'play' })).toBeNull();
    expect(parseWatchCommand(null)).toBeNull();
    expect(parseWatchCommand('play')).toBeNull();
  });
});

describe('watch protocol: the state the watch shows', () => {
  it('has the fixture shape, plus the artwork URL the phone turns into bytes', () => {
    const state = toWatchState(snapshot(), options);
    const { artworkUrl, ...rest } = state;
    expect(rest).toEqual(fixtures.state);
    expect(artworkUrl).toContain('/Images/Primary');
  });

  it('says nothing is playing for an empty queue', () => {
    const state = toWatchState(
      snapshot({ queue: Q.emptyQueue, status: 'idle', volume: 1 }),
      options,
    );
    const { artworkUrl, ...rest } = state;
    expect(rest).toEqual(fixtures.nothingPlaying);
    expect(artworkUrl).toBeNull();
  });

  it('counts loading as playing, paused as not, and a repeating queue always has a next song', () => {
    expect(toWatchState(snapshot({ status: 'loading' }), options).playing).toBe(true);
    expect(toWatchState(snapshot({ status: 'paused' }), options).playing).toBe(false);
    const last = snapshot();
    const atEnd = { ...last, queue: { ...last.queue, index: 2 } };
    expect(toWatchState(atEnd, options).hasNext).toBe(false);
    expect(
      toWatchState({ ...atEnd, queue: { ...atEnd.queue, repeat: 'all' } }, options).hasNext,
    ).toBe(true);
  });

  it('takes the length from the song until the media reports it, and the heart from the library', () => {
    const state = toWatchState(snapshot({ duration: 0 }), { ...options, liked: () => true });
    expect(state.duration).toBe(125);
    expect(state.liked).toBe(true);
  });
});

describe('watch protocol: when to send', () => {
  const base = toWatchState(snapshot(), options);
  const later = (seconds: number, extra: Partial<WatchState> = {}): WatchState => ({
    ...base,
    at: base.at + seconds * 1000,
    ...extra,
  });

  it('sends the first state and every change the watch cannot work out itself', () => {
    expect(shouldSendWatchState(null, base)).toBe(true);
    expect(shouldSendWatchState(base, later(1, { playing: false }))).toBe(true);
    expect(shouldSendWatchState(base, later(1, { trackId: 't2' }))).toBe(true);
    expect(shouldSendWatchState(base, later(1, { liked: true }))).toBe(true);
    expect(shouldSendWatchState(base, later(1, { volume: 0.5 }))).toBe(true);
    expect(shouldSendWatchState(base, later(1, { artworkUrl: null }))).toBe(true);
    expect(shouldSendWatchState(base, later(1, { hasNext: false }))).toBe(true);
    expect(shouldSendWatchState(base, later(1, { ack: 5 }))).toBe(true);
  });

  it('keeps quiet while the clock only moves forward, and sends a seek', () => {
    expect(shouldSendWatchState(base, later(10, { position: 40 }))).toBe(false);
    expect(shouldSendWatchState(base, later(10, { position: 41.5 }))).toBe(false);
    expect(shouldSendWatchState(base, later(10, { position: 90 }))).toBe(true);
    expect(shouldSendWatchState(base, later(10, { position: 5 }))).toBe(true);
  });

  it('while buffering, the clock stands still, and the end of buffering is sent', () => {
    const loading = toWatchState(snapshot({ status: 'loading' }), options);
    expect(loading).toMatchObject({ playing: true, buffering: true });
    expect(shouldSendWatchState(loading, { ...loading, at: loading.at + 10_000 })).toBe(false);
    expect(shouldSendWatchState(loading, { ...loading, buffering: false })).toBe(true);
  });

  it('while paused, the position should stand still', () => {
    const paused = { ...base, playing: false };
    expect(shouldSendWatchState(paused, { ...paused, at: paused.at + 10_000 })).toBe(false);
    expect(shouldSendWatchState(paused, { ...paused, at: paused.at + 10_000, position: 40 })).toBe(
      true,
    );
  });
});

describe('watch protocol: doing what the watch asked', () => {
  function target(current: string | null = 't1'): jest.Mocked<WatchCommandTarget> {
    return {
      play: jest.fn(),
      pause: jest.fn(),
      next: jest.fn(),
      previous: jest.fn(),
      setVolume: jest.fn(),
      currentTrackId: jest.fn(() => current),
      setLiked: jest.fn(),
    };
  }

  it('runs each command on the player', () => {
    const t = target();
    for (const { message } of fixtures.commands) {
      expect(applyWatchCommand(parseWatchCommand(message)!, t)).toBe(true);
    }
    expect(t.play).toHaveBeenCalledTimes(1);
    expect(t.pause).toHaveBeenCalledTimes(1);
    expect(t.next).toHaveBeenCalledTimes(1);
    expect(t.previous).toHaveBeenCalledTimes(1);
    expect(t.setVolume).toHaveBeenCalledWith(0.4);
    expect(t.setLiked).toHaveBeenCalledWith('t1', true);
  });

  it('clamps the volume', () => {
    const t = target();
    applyWatchCommand({ v: 1, id: 1, command: 'volume', value: 1.7 }, t);
    applyWatchCommand({ v: 1, id: 1, command: 'volume', value: -3 }, t);
    expect(t.setVolume.mock.calls).toEqual([[1], [0]]);
  });

  it('drops a like for a song that is no longer playing', () => {
    const t = target('t2');
    expect(applyWatchCommand({ v: 1, id: 1, command: 'like', trackId: 't1', value: true }, t)).toBe(
      false,
    );
    expect(t.setLiked).not.toHaveBeenCalled();
  });
});

describe('the watch target', () => {
  it("uses the dark theme's primary as its accent", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const config = require('../../targets/watch/expo-target.config.js') as {
      colors: { $accent: string; danger: string };
    };
    expect(config.colors.$accent).toBe(colors.dark.primary);
    expect(config.colors.danger).toBe(colors.dark.danger);
  });

  it('has every watch string in English and Gujarati', () => {
    const keys = (language: string) =>
      readFileSync(
        join(__dirname, `../../targets/watch/${language}.lproj/Localizable.strings`),
        'utf8',
      )
        .split('\n')
        .map((line) => /^"([^"]+)"\s*=\s*"(.*)";$/.exec(line.trim()))
        .filter((match): match is RegExpExecArray => !!match && match[2] !== '')
        .map((match) => match[1])
        .sort();
    expect(keys('en').length).toBeGreaterThan(10);
    expect(keys('gu')).toEqual(keys('en'));
  });
});
