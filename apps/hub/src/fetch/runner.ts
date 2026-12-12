/**
 * Runs requests one at a time in the hub process and recovers after a restart: `requested` rows
 * start again, in-flight singles are marked failed (`interrupted`) since a half-done download
 * cannot be resumed safely, album rows waiting on Lidarr keep waiting. The queue never wedges: a
 * run that throws is logged and the next request still runs.
 */
import type { Stores } from '../db/index.js';
import type { EventBus } from '../events/bus.js';
import type { HealthState } from '../health.js';
import type { Logger } from '../log.js';
import type { Pipeline } from './pipeline.js';

export const ALBUM_POLL_MS = 60_000;
/** How often due catalogue-busy retries are looked for. */
export const RETRY_CHECK_MS = 2_000;

export function createRunner(options: {
  pipeline: Pipeline;
  stores: Stores;
  bus: EventBus;
  log: Logger;
  albumPollMs?: number;
  /** Told whether the database took the sweep, for `/health`. */
  health?: HealthState;
}) {
  const { pipeline, stores, bus, log } = options;
  const queue: string[] = [];
  /** Discover's songs (F88): run only when nobody's own ask is waiting. */
  const background: string[] = [];
  let running: Promise<void> | undefined;
  /** The request `pipeline.run` is working on now. */
  let current: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let retryTimer: NodeJS.Timeout | undefined;

  async function drain(): Promise<void> {
    try {
      for (
        let id = queue.shift() ?? background.shift();
        id !== undefined;
        id = queue.shift() ?? background.shift()
      ) {
        try {
          current = id;
          await pipeline.run(id);
        } catch (error) {
          // `run()` writes its own failures; this is the last line of defence for the queue.
          log.error(
            { request: id, error: error instanceof Error ? error.message : String(error) },
            'request run threw',
          );
        } finally {
          current = undefined;
        }
      }
    } finally {
      running = undefined;
    }
  }

  let ticking = false;
  /**
   * Expired catalogue answers and token checks go; requests waiting out a busy MusicBrainz run
   * again; the album poll runs. One tick at a time: the
   * poll can wait on Lidarr for longer than the interval, and a second tick over the first would
   * finish the same album twice (production AG).
   */
  async function tick(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      try {
        stores.cache.sweep();
        options.health?.markDatabase(true);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        options.health?.markDatabase(false, message);
        log.error({ error: message }, 'database write failed (health is degraded)');
      }
      for (const id of pipeline.dueRetries()) enqueue(id);
      await pipeline.pollAlbums();
    } finally {
      ticking = false;
    }
  }

  function enqueue(id: string, opts: { background?: boolean } = {}): void {
    if (queue.includes(id) || background.includes(id)) return;
    (opts.background ? background : queue).push(id);
    if (!running) running = drain();
  }

  /** A background request a person now asks for runs before the remaining background ones. */
  function promote(id: string): void {
    const at = background.indexOf(id);
    if (at === -1) return;
    background.splice(at, 1);
    queue.push(id);
  }

  return {
    enqueue,
    promote,
    /**
     * True while `pipeline.run` is still on this request: a cancelled one stays here until the
     * run reaches its next check, so a retry must wait for it or two runs would fetch it.
     */
    isRunning(id: string): boolean {
      return current === id;
    },
    pending(): number {
      return queue.length + background.length + (running ? 1 : 0);
    },
    /** Awaits everything queued so far; tests use it. */
    idle(): Promise<void> {
      return running ?? Promise.resolve();
    },
    recover(): void {
      for (const status of ['finding', 'downloading', 'importing'] as const) {
        for (const req of stores.requests.listByStatus(status)) {
          if (req.kind === 'album' && status === 'finding') continue;
          const failed = stores.requests.update(req.id, {
            status: 'failed',
            reason: 'interrupted',
            detail: 'The hub restarted while this was in progress',
          });
          // The watchers hear it too, as they hear every other change (F87).
          if (failed)
            for (const who of [failed.requestedBy, ...(failed.watchers ?? [])])
              bus.publish(who, { type: 'request', request: failed });
        }
      }
      const pending = stores.requests.listByStatus('requested');
      for (const req of pending)
        this.enqueue(req.id, req.origin === 'discover' ? { background: true } : {});
      if (pending.length > 0) log.info({ count: pending.length }, 'requests resumed after restart');
    },
    start(): void {
      this.recover();
      void tick();
      timer = setInterval(() => void tick(), options.albumPollMs ?? ALBUM_POLL_MS);
      timer.unref();
      // A song waiting out a busy MusicBrainz runs again within seconds of its retry time, not at
      // the next album poll (a minute later): the person is watching the row.
      retryTimer = setInterval(() => {
        for (const id of pipeline.dueRetries()) enqueue(id);
      }, RETRY_CHECK_MS);
      retryTimer.unref();
    },
    /** The minute tick, callable by tests; a tick already running makes this one a no-op. */
    tick,
    stop(): void {
      if (timer) clearInterval(timer);
      if (retryTimer) clearInterval(retryTimer);
      timer = undefined;
      retryTimer = undefined;
    },
  };
}
export type Runner = ReturnType<typeof createRunner>;
