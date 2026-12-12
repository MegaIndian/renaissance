/**
 * Scrobbling (F60) on the hub: connections per profile, "now playing" passed straight on, and every
 * scrobble queued in the database first and sent from there, so a closed tab, a hub restart or a
 * service that is down loses nothing. Failed sends retry with backoff; a connection the service no
 * longer accepts holds its queue until the person connects again.
 */
import { randomBytes } from 'node:crypto';

import { SCROBBLE_SERVICES, shouldScrobble } from '@renaissance/core/scrobble';
import type {
  ListenAnswer,
  ListenInput,
  ScrobbleAccount,
  ScrobbleService,
  ScrobbleSong,
  ScrobbleStatus,
} from '@renaissance/core/scrobble';

import type { CacheStore } from '../db/cache.js';
import type { Logger } from '../log.js';
import { asSendError, ScrobbleSendError } from './errors.js';
import type { LastfmClient } from './lastfm.js';
import type { ListenBrainzClient } from './listenbrainz.js';
import type { Sealer } from './sealer.js';
import type { AccountRow, QueueRow, ScrobbleStore } from './store.js';

/** First retry after a minute, doubling, at most six hours apart. */
export const RETRY_BASE_MS = 60_000;
export const RETRY_MAX_MS = 6 * 60 * 60_000;
/** Both services turn down scrobbles older than this; the queue lets them go. */
export const MAX_AGE_S = 14 * 24 * 60 * 60;
/** How long a Last.fm connect may take between leaving for Last.fm and coming back. */
export const CONNECT_STATE_TTL_MS = 15 * 60_000;
/** A held account's rows are looked at again after this long (or at once when it reconnects). */
const HOLD_MS = 365 * 24 * 60 * 60_000;
/** Listens may arrive a little ahead of the hub's clock; never far ahead. */
const FUTURE_SLACK_S = 5 * 60;

export function retryDelay(attempts: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts), RETRY_MAX_MS);
}

export class ScrobbleUserError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ScrobbleUserError';
    this.status = status;
    this.code = code;
  }
}

export interface ScrobbleServiceDeps {
  store: ScrobbleStore;
  sealer: Sealer;
  cache: CacheStore;
  /** Undefined when the hub has no Last.fm API key and secret. */
  lastfm?: LastfmClient;
  listenbrainz: ListenBrainzClient;
  log: Logger;
  now?: () => number;
}

export function scrobbleService(deps: ScrobbleServiceDeps) {
  const { store, sealer, cache, lastfm, listenbrainz, log } = deps;
  const now = deps.now ?? (() => Date.now());
  const context = (profile: string, service: ScrobbleService) => `${profile}:${service}`;
  const stateKey = (profile: string) => `scrobble:lastfm-state:${profile}`;

  function credential(account: AccountRow): string | null {
    return sealer.open(account.credential, context(account.profile, account.service));
  }

  function accountView(account: AccountRow | undefined): ScrobbleAccount {
    if (!account) return { connected: false };
    return {
      connected: true,
      user: account.userName,
      connectedAt: account.connectedAt,
      ...(account.lastScrobbleAt ? { lastScrobbleAt: account.lastScrobbleAt } : {}),
      ...(account.lastScrobble ? { lastScrobble: account.lastScrobble } : {}),
      ...(account.error ? { error: account.error } : {}),
      ...(account.errorAt ? { errorAt: account.errorAt } : {}),
    };
  }

  function status(profile: string): ScrobbleStatus {
    return {
      enabled: store.enabled(profile),
      lastfm: { available: lastfm !== undefined, ...accountView(store.account(profile, 'lastfm')) },
      listenbrainz: accountView(store.account(profile, 'listenbrainz')),
      queued: store.queued(profile),
    };
  }

  /** The accounts a send may use now: connected, not waiting on a reconnect, credential opens. */
  function usable(profile: string): { account: AccountRow; secret: string }[] {
    const out: { account: AccountRow; secret: string }[] = [];
    for (const account of store.accounts(profile)) {
      if (account.service === 'lastfm' && !lastfm) continue;
      if (account.error === 'reconnect') continue;
      const secret = credential(account);
      if (secret === null) {
        // Another key than the one it was sealed with (the secret changed): only a new connect helps.
        store.setError(profile, account.service, 'reconnect');
        log.warn(
          { kind: 'scrobble', service: account.service, profile },
          'a scrobbling credential does not open with this key; it must be connected again',
        );
        continue;
      }
      out.push({ account, secret });
    }
    return out;
  }

  async function sendOne(row: QueueRow, secret: string): Promise<'sent' | 'ignored'> {
    if (row.service === 'lastfm') {
      if (!lastfm) throw new ScrobbleSendError('lastfm', 'failed', 'Last.fm is not configured');
      return (await lastfm.scrobble(secret, row.song, row.listenedAt)) === 'accepted'
        ? 'sent'
        : 'ignored';
    }
    await listenbrainz.listen(secret, row.song, row.listenedAt);
    return 'sent';
  }

  let flushing: Promise<number> | null = null;
  let again = false;

  /** What a pass does with a profile's rows for one service. */
  type Route = { secret: string } | 'pause' | 'hold' | 'drop';

  function route(profile: string, service: ScrobbleService): Route {
    // No Last.fm keys on this hub (yet): the rows stay due for when they are back.
    if (service === 'lastfm' && !lastfm) return 'pause';
    const account = store.account(profile, service);
    if (!account) return 'drop';
    if (account.error === 'reconnect') return 'hold';
    const secret = credential(account);
    if (secret === null) {
      // Another key than the one it was sealed with (the secret changed): only a new connect helps.
      store.setError(profile, service, 'reconnect');
      log.warn(
        { kind: 'scrobble', service, profile },
        'a scrobbling credential does not open with this key; it must be connected again',
      );
      return 'hold';
    }
    return { secret };
  }

  /** Sends every due scrobble, oldest first; returns how many went. One pass at a time. */
  async function flushOnce(): Promise<number> {
    const t = now();
    const dropped = store.prune(t, MAX_AGE_S);
    if (dropped > 0)
      log.warn({ kind: 'scrobble', dropped }, 'scrobbles older than two weeks were let go');
    let sent = 0;
    const routes = new Map<string, Route>();
    /** Services that failed for everyone this pass (down, busy, the hub's own key refused). */
    const pausedServices = new Set<ScrobbleService>();
    for (const row of store.due(t, 200)) {
      if (pausedServices.has(row.service)) continue;
      const key = context(row.profile, row.service);
      let r = routes.get(key);
      if (r === undefined) {
        r = route(row.profile, row.service);
        routes.set(key, r);
      }
      if (r === 'pause') continue;
      if (r === 'drop') {
        store.drop(row.id);
        continue;
      }
      if (r === 'hold') {
        // Waiting on a reconnect: the rows wait with it, and a reconnect releases them.
        store.hold(row.profile, row.service, now() + HOLD_MS, 'reconnect');
        continue;
      }
      try {
        const result = await sendOne(row, r.secret);
        if (result === 'sent') {
          store.sent(row, now());
          sent += 1;
        } else {
          store.drop(row.id);
          store.setError(row.profile, row.service, 'rejected');
        }
      } catch (raw) {
        const error = asSendError(row.service, raw);
        const line = {
          kind: 'scrobble',
          service: row.service,
          code: error.code,
          attempts: row.attempts + 1,
        };
        if (error.code === 'hub_config')
          log.error(line, `the hub's own ${row.service} key was refused: ${error.message}`);
        else log.warn(line, `a scrobble did not go: ${error.message}`);
        store.setError(row.profile, row.service, error.code);
        if (error.code === 'rejected') store.drop(row.id);
        else if (error.code === 'reconnect') {
          store.hold(row.profile, row.service, now() + HOLD_MS, 'reconnect');
          routes.set(key, 'hold');
        } else {
          store.retry(row.id, now() + retryDelay(row.attempts), error.code);
          // Down, busy or the hub's key: the rest wait for a later pass, untouched.
          if (error.code !== 'failed') pausedServices.add(row.service);
        }
      }
    }
    return sent;
  }

  function flush(): Promise<number> {
    if (flushing) {
      again = true;
      return flushing;
    }
    flushing = (async () => {
      let total = 0;
      try {
        do {
          again = false;
          total += await flushOnce();
        } while (again);
      } finally {
        // Cleared in the same step as the last `again` check, so a request that lands after it
        // starts a new pass instead of joining the one that is ending.
        flushing = null;
      }
      return total;
    })();
    return flushing;
  }

  /** A pass in the background; a failure is logged, never thrown into the caller or the process. */
  function kick(): void {
    flush().catch((error: unknown) =>
      log.error(
        { kind: 'scrobble', error: error instanceof Error ? error.message : String(error) },
        'a scrobble queue pass failed',
      ),
    );
  }

  return {
    status,
    flush,
    kick,

    /**
     * The profile's ListenBrainz account for reads on its behalf (F49 recommendations): the user
     * name and token, `reconnect` when ListenBrainz refused it or it no longer opens, or null when
     * not connected. The token never leaves the hub.
     */
    listenBrainzAccount(profile: string): { user: string; token: string } | 'reconnect' | null {
      const account = store.account(profile, 'listenbrainz');
      if (!account) return null;
      if (account.error === 'reconnect') return 'reconnect';
      const token = credential(account);
      if (token === null) {
        store.setError(profile, 'listenbrainz', 'reconnect');
        return 'reconnect';
      }
      return { user: account.userName, token };
    },

    /**
     * ListenBrainz refused `token` on a read: the account waits for a new connect, as on a send,
     * but only while it still holds that token (a reconnect during the read keeps the new one).
     */
    listenBrainzRefused(profile: string, token: string): void {
      const account = store.account(profile, 'listenbrainz');
      if (!account || credential(account) !== token) return;
      store.setError(profile, 'listenbrainz', 'reconnect');
    },

    setEnabled(profile: string, enabled: boolean): ScrobbleStatus {
      store.setEnabled(profile, enabled);
      return status(profile);
    },

    /** The Last.fm page to send the browser to, with a one-time state bound to this profile. */
    lastfmConnectUrl(profile: string, callback: string): string {
      if (!lastfm)
        throw new ScrobbleUserError(
          409,
          'lastfm_not_configured',
          'This hub has no Last.fm API key; set LASTFM_API_KEY and LASTFM_API_SECRET.',
        );
      const state = randomBytes(16).toString('hex');
      cache.set(stateKey(profile), state, CONNECT_STATE_TTL_MS);
      const back = new URL(callback);
      back.searchParams.set('state', state);
      return lastfm.authUrl(back.toString());
    },

    async lastfmSession(profile: string, token: string, state: string): Promise<ScrobbleStatus> {
      if (!lastfm)
        throw new ScrobbleUserError(409, 'lastfm_not_configured', 'Last.fm is not configured.');
      const expected = cache.get<string>(stateKey(profile));
      // One use only, and only by the profile that started it (a link from someone else cannot
      // connect this profile to their Last.fm).
      cache.delete(stateKey(profile));
      if (!expected || expected !== state)
        throw new ScrobbleUserError(400, 'lastfm_state', 'Start the Last.fm connection again.');
      let session: { key: string; name: string };
      try {
        session = await lastfm.getSession(token);
      } catch (raw) {
        const error = asSendError('lastfm', raw);
        if (error.code === 'hub_config') {
          log.error(
            { kind: 'scrobble', service: 'lastfm' },
            `the hub's Last.fm key was refused: ${error.message}`,
          );
          throw new ScrobbleUserError(503, 'lastfm_hub_key', "Last.fm refused this hub's API key.");
        }
        throw new ScrobbleUserError(
          error.code === 'unreachable' || error.code === 'rate_limited' ? 503 : 400,
          error.code === 'unreachable' || error.code === 'rate_limited'
            ? 'lastfm_unreachable'
            : 'lastfm_refused',
          'Last.fm did not confirm the connection.',
        );
      }
      store.connect(
        profile,
        'lastfm',
        session.name,
        sealer.seal(session.key, context(profile, 'lastfm')),
      );
      store.release(profile, 'lastfm', now());
      kick();
      return status(profile);
    },

    async listenBrainzConnect(profile: string, token: string): Promise<ScrobbleStatus> {
      let user: string | null;
      try {
        user = await listenbrainz.validate(token);
      } catch (raw) {
        const error = asSendError('listenbrainz', raw);
        if (error.code === 'unreachable' || error.code === 'rate_limited')
          throw new ScrobbleUserError(
            503,
            'listenbrainz_unreachable',
            'ListenBrainz did not answer; try again shortly.',
          );
        user = null;
      }
      if (!user)
        throw new ScrobbleUserError(
          400,
          'listenbrainz_token',
          'ListenBrainz did not accept that token.',
        );
      store.connect(
        profile,
        'listenbrainz',
        user,
        sealer.seal(token, context(profile, 'listenbrainz')),
      );
      store.release(profile, 'listenbrainz', now());
      kick();
      return status(profile);
    },

    disconnect(profile: string, service: ScrobbleService): ScrobbleStatus {
      store.disconnect(profile, service);
      return status(profile);
    },

    /** Passed straight on; never queued (it means nothing later) and never fails the caller. */
    async nowPlaying(profile: string, song: ScrobbleSong): Promise<void> {
      if (!store.enabled(profile)) return;
      await Promise.all(
        usable(profile).map(async ({ account, secret }) => {
          try {
            if (account.service === 'lastfm') await lastfm?.updateNowPlaying(secret, song);
            else await listenbrainz.playingNow(secret, song);
          } catch (raw) {
            const error = asSendError(account.service, raw);
            // Only a refused connection is worth saying; a missed "now playing" is not.
            if (error.code === 'reconnect') store.setError(profile, account.service, 'reconnect');
          }
        }),
      );
    },

    /** A finished listen: checked against the rule, queued per connected service, then sent. */
    listen(profile: string, input: ListenInput): ListenAnswer['result'] {
      if (!store.enabled(profile)) return 'off';
      const nowS = Math.floor(now() / 1000);
      if (
        // A second of slack: the player measures listening in whole updates.
        !shouldScrobble(input.song.duration, input.played + 1) ||
        input.listenedAt > nowS + FUTURE_SLACK_S ||
        input.listenedAt < nowS - MAX_AGE_S
      )
        return 'skipped';
      const services = store
        .accounts(profile)
        .map((a) => a.service)
        .filter((s) => s !== 'lastfm' || lastfm !== undefined);
      if (services.length === 0) return 'off';
      let queued = 0;
      for (const service of SCROBBLE_SERVICES) {
        if (!services.includes(service)) continue;
        if (store.isDuplicate(profile, service, input.song.id, input.listenedAt)) continue;
        if (store.enqueue(profile, service, input.song, input.listenedAt, now())) queued += 1;
      }
      if (queued === 0) return 'duplicate';
      kick();
      return 'queued';
    },
  };
}
export type ScrobbleHubService = ReturnType<typeof scrobbleService>;
