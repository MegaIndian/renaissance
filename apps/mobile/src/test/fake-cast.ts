/**
 * A Chromecast in memory for the cast tests: a session whose media client records what it was
 * asked and lets a test play the receiver's side (status, progress, volume, the session ending).
 */
import type { MediaLoadRequest, MediaStatus } from 'react-native-google-cast';

import type { CastClientLike } from '@/lib/cast/control';
import type { CastSdkLike } from '@/lib/cast/session';

type Handler<T extends unknown[]> = (...args: T) => void;

class Emitter<T extends unknown[]> {
  handlers = new Set<Handler<T>>();
  add = (handler: Handler<T>) => {
    this.handlers.add(handler);
    return { remove: () => this.handlers.delete(handler) };
  };
  fire(...args: T) {
    for (const handler of [...this.handlers]) handler(...args);
  }
}

export class FakeClient implements CastClientLike {
  loads: MediaLoadRequest[] = [];
  log: string[] = [];
  refuse = false;
  status = new Emitter<[MediaStatus | null]>();
  progress = new Emitter<[number, number]>();
  loadMedia(request: MediaLoadRequest) {
    this.loads.push(request);
    return this.refuse ? Promise.reject(new Error('LOAD_FAILED')) : Promise.resolve();
  }
  play() {
    this.log.push('play');
    return Promise.resolve();
  }
  pause() {
    this.log.push('pause');
    return Promise.resolve();
  }
  seek(options: { position: number }) {
    this.log.push(`seek ${options.position}`);
    return Promise.resolve();
  }
  onMediaStatusUpdated(handler: Handler<[MediaStatus | null]>) {
    return this.status.add(handler);
  }
  onMediaProgressUpdated(handler: Handler<[number, number]>) {
    return this.progress.add(handler);
  }
  /** The receiver reports a state, as the SDK's status update does. */
  state(playerState: string, idleReason: string | null = null, streamDuration?: number) {
    this.status.fire({
      playerState,
      idleReason,
      isMuted: false,
      playbackRate: 1,
      queueItems: [],
      streamPosition: 0,
      volume: 1,
      ...(streamDuration ? { mediaInfo: { contentUrl: '', streamDuration } } : {}),
    } as unknown as MediaStatus);
  }
  get listening() {
    return this.status.handlers.size + this.progress.handlers.size;
  }
}

export class FakeSession {
  client = new FakeClient();
  volume = 0.4;
  volumes: number[] = [];
  name: string | null = 'Living Room TV';
  getClient() {
    return this.client;
  }
  getVolume() {
    return Promise.resolve(this.volume);
  }
  setVolume(volume: number) {
    this.volumes.push(volume);
    this.volume = volume;
  }
  getCastDevice() {
    return Promise.resolve(this.name === null ? null : { friendlyName: this.name });
  }
}

export class FakeCastSdk implements CastSdkLike {
  current: FakeSession | null = null;
  castState = 'notConnected';
  dialogs = 0;
  discovery = 0;
  ended: boolean[] = [];
  starting = new Emitter<[]>();
  started = new Emitter<[FakeSession]>();
  resumed = new Emitter<[FakeSession]>();
  failed = new Emitter<[unknown, string]>();
  endedEvents = new Emitter<[unknown, string | undefined]>();
  stateChanged = new Emitter<[string]>();

  showCastDialog() {
    this.dialogs += 1;
    return Promise.resolve(true);
  }
  getCastState() {
    return Promise.resolve(this.castState);
  }
  onCastStateChanged(listener: Handler<[string]>) {
    return this.stateChanged.add(listener);
  }
  discoveryManager = {
    startDiscovery: () => {
      this.discovery += 1;
      return Promise.resolve();
    },
  };
  sessionManager = {
    endCurrentSession: (stopCasting?: boolean) => {
      this.ended.push(!!stopCasting);
      const was = this.current;
      this.current = null;
      if (was) this.endedEvents.fire(was, undefined);
      return Promise.resolve();
    },
    getCurrentCastSession: () => Promise.resolve(this.current),
    onSessionStarting: (handler: Handler<[]>) => this.starting.add(handler),
    onSessionStarted: (handler: Handler<[FakeSession]>) => this.started.add(handler),
    onSessionResumed: (handler: Handler<[FakeSession]>) => this.resumed.add(handler),
    onSessionStartFailed: (handler: Handler<[unknown, string]>) => this.failed.add(handler),
    onSessionEnded: (handler: Handler<[unknown, string | undefined]>) =>
      this.endedEvents.add(handler),
  };

  /** A TV picked in the dialog: the session starts. */
  pick(session = new FakeSession()): FakeSession {
    this.starting.fire();
    this.current = session;
    this.started.fire(session);
    return session;
  }

  /** The TV ends the session (turned off, another phone took over). */
  dropFromTv() {
    const was = this.current;
    this.current = null;
    this.endedEvents.fire(was, undefined);
  }
}
