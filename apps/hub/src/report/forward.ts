/**
 * Crash reports to an error service (F71, ADR 0025). With `RENAISSANCE_SENTRY_DSN` set, the hub
 * forwards its own errors and the problems a device chose to share, as Sentry envelopes, to Sentry
 * or to a self-hosted GlitchTip (same API). Every event is scrubbed (`scrub.ts`), sampled and rate
 * limited here; the browser never talks to the service and never holds the DSN. Sending is best
 * effort: a failure is counted and never logged through the error log, so it cannot loop.
 */
import { randomUUID } from 'node:crypto';

import type { Fetch } from '../http.js';
import type { Logger } from '../log.js';
import { namedInDetail, scrubBreadcrumbs, scrubHeaders, scrubRecord, scrubText } from './scrub.js';
import type { Breadcrumb } from './scrub.js';

/** A parsed DSN: `https://<public key>@<host>[:port][/<path>]/<project id>`. */
export interface Dsn {
  /** Where envelopes are posted. */
  endpoint: string;
  publicKey: string;
  /** The host name alone, safe to show the person. */
  host: string;
}

/** The DSN's parts, or undefined when it is not one. */
export function parseDsn(dsn: string): Dsn | undefined {
  let url: URL;
  try {
    url = new URL(dsn.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  let publicKey: string;
  try {
    publicKey = decodeURIComponent(url.username);
  } catch {
    return undefined;
  }
  if (!publicKey) return undefined;
  const parts = url.pathname.split('/').filter(Boolean);
  const project = parts.pop();
  if (!project || !/^\d+$/.test(project)) return undefined;
  const prefix = parts.length ? `/${parts.join('/')}` : '';
  return {
    endpoint: `${url.protocol}//${url.host}${prefix}/api/${project}/envelope/`,
    publicKey,
    host: url.hostname,
  };
}

/** One problem to forward, before scrubbing. */
export interface CrashInput {
  source: 'web' | 'hub';
  level: 'warn' | 'error';
  kind: string;
  message: string;
  detail?: Record<string, unknown>;
  at?: string;
  /** Keep the song's title and artist (the device's "include what was playing"). */
  playing?: boolean;
  /** The page the player was on (path only). */
  page?: string;
  /** Request headers; only the browser's name and language survive. */
  headers?: Record<string, string | string[] | undefined>;
  /** The web build's SHA; the hub's own events use the hub's release. */
  release?: string;
  /** Earlier problems in the same report. */
  breadcrumbs?: Breadcrumb[];
}

export interface ForwarderOptions {
  dsn: Dsn;
  /** The hub's release: its build SHA when the image carries one, else `hub@<version>`. */
  release: string;
  environment: string;
  /** 0 to 1: the share of events sent. */
  sampleRate: number;
  /** Events a minute across the house; past it they are dropped and counted. */
  perMinute: number;
  fetch: Fetch;
  /** The container's own log for the forwarder's failures (never the error log: no loop). */
  log?: Logger;
  /**
   * Strings to blank in every event, any case: the house's profile names, the configured services'
   * host names and their keys and passwords.
   */
  redact?: () => readonly string[];
  version: string;
  random?: () => number;
  now?: () => number;
  timeoutMs?: number;
}

export interface ForwarderStats {
  sent: number;
  dropped: number;
  sampledOut: number;
  failed: number;
}

/** The same problem is forwarded once a minute at most. */
const REPEAT_MS = 60_000;

/** The kinds the player reports (`apps/web`); anything else a client sends is `other`. */
const WEB_KINDS = new Set(['crash', 'playback', 'sample', 'report', 'request', 'hub']);
/** The fields a hub event keeps: codes and numbers, never the free text a log line carries. */
const HUB_FIELDS = new Set([
  'reason',
  'status',
  'service',
  'code',
  'method',
  'url',
  'attempt',
  'attempts',
  'stage',
  'state',
]);

export function crashForwarder(options: ForwarderOptions) {
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const stats: ForwarderStats = { sent: 0, dropped: 0, sampledOut: 0, failed: 0 };
  const capacity = Math.max(0, options.perMinute);
  let tokens = capacity;
  let refilledAt = now();
  let pausedUntil = 0;
  const lastSeen = new Map<string, number>();
  const inFlight = new Set<Promise<void>>();

  function take(): boolean {
    const t = now();
    tokens = Math.min(capacity, tokens + ((t - refilledAt) / 60_000) * capacity);
    refilledAt = t;
    if (t < pausedUntil || tokens < 1) return false;
    tokens -= 1;
    return true;
  }

  /** The redact list; the last good one when the database cannot be read (a disk gone bad). */
  let lastRedact: readonly string[] = [];
  function redactList(): readonly string[] {
    try {
      lastRedact = options.redact?.() ?? [];
    } catch {
      /* keep the last list */
    }
    return lastRedact;
  }

  /** The client's `kind`, from the known set; the hub's own as logged. */
  function kindOf(input: CrashInput): string {
    if (input.source === 'web') return WEB_KINDS.has(input.kind) ? input.kind : 'other';
    return input.kind.slice(0, 40);
  }

  function event(input: CrashInput): Record<string, unknown> {
    const playing = input.playing === true && input.source === 'web';
    // Not playing: a song named in the detail is also blanked where the message repeats it.
    const scrub = {
      playing,
      redact: [...redactList(), ...(playing ? [] : namedInDetail(input.detail))],
    };
    const kind = scrubText(kindOf(input), scrub).slice(0, 40);
    const message = scrubText(input.message, scrub) || kind;
    const headers = input.headers ? scrubHeaders(input.headers, scrub) : {};
    // The hub's log lines carry titles and paths in free text (`detail`, `error`): only codes go.
    const detail =
      input.source === 'hub' && input.detail
        ? Object.fromEntries(Object.entries(input.detail).filter(([k]) => HUB_FIELDS.has(k)))
        : input.detail;
    const extra = detail ? scrubRecord(detail, scrub) : {};
    const release =
      input.source === 'web'
        ? input.release && /^[0-9a-f]{7,40}$/i.test(input.release)
          ? input.release
          : undefined
        : options.release;
    const body: Record<string, unknown> = {
      event_id: randomUUID().replace(/-/g, ''),
      timestamp: input.at ?? new Date(now()).toISOString(),
      platform: input.source === 'web' ? 'javascript' : 'node',
      level: input.level === 'warn' ? 'warning' : 'error',
      logger: `renaissance.${input.source}`,
      ...(release ? { release } : {}),
      environment: options.environment,
      message: { formatted: message },
      tags: { source: input.source, kind },
      extra,
      // A hub line's message is fixed; its reason tells one failure from another.
      fingerprint: [
        input.source,
        kind,
        message,
        ...(typeof extra['reason'] === 'string' ? [extra['reason']] : []),
      ],
      sdk: { name: 'renaissance-hub', version: options.version },
    };
    if (input.page || Object.keys(headers).length)
      body['request'] = {
        ...(input.page ? { url: scrubText(input.page.split(/[?#]/)[0] ?? '', scrub) } : {}),
        headers,
      };
    if (input.breadcrumbs?.length)
      body['breadcrumbs'] = {
        // Earlier problems never keep a song, whatever this one's answer.
        values: scrubBreadcrumbs(input.breadcrumbs, { playing: false, redact: redactList() }),
      };
    return body;
  }

  async function send(body: Record<string, unknown>): Promise<void> {
    const envelope = [
      JSON.stringify({ event_id: body['event_id'], sent_at: new Date(now()).toISOString() }),
      JSON.stringify({ type: 'event', content_type: 'application/json' }),
      JSON.stringify(body),
    ].join('\n');
    try {
      const res = await options.fetch(options.dsn.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sentry-envelope',
          'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${options.dsn.publicKey}, sentry_client=renaissance-hub/${options.version}`,
        },
        body: `${envelope}\n`,
        signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
      });
      if (res.status === 429) {
        // The service asked for a pause: honour its retry-after (seconds), a minute when absent.
        const wait = Number(res.headers.get('retry-after'));
        pausedUntil = now() + (Number.isFinite(wait) && wait > 0 ? wait * 1000 : 60_000);
      }
      if (!res.ok) throw new Error(`status ${res.status}`);
      stats.sent += 1;
    } catch (error) {
      stats.failed += 1;
      options.log?.warn(
        {
          kind: 'crash-forward',
          host: options.dsn.host,
          reason: error instanceof Error ? error.message : 'failed',
        },
        'the error service did not take a crash report',
      );
    }
  }

  return {
    host: options.dsn.host,
    /** Forwards one problem unless it is sampled out, repeated within a minute, or over the limit. */
    capture(input: CrashInput): boolean {
      if (options.sampleRate <= 0 || random() >= options.sampleRate) {
        stats.sampledOut += 1;
        return false;
      }
      // Repeats and the limit are checked before any scrubbing: a flood costs nothing.
      const reason = typeof input.detail?.['reason'] === 'string' ? input.detail['reason'] : '';
      const key = `${input.source}|${kindOf(input)}|${input.message.slice(0, 200)}|${reason.slice(0, 80)}`;
      const t = now();
      const seen = lastSeen.get(key);
      if (seen !== undefined && t - seen < REPEAT_MS) {
        stats.dropped += 1;
        return false;
      }
      if (!take()) {
        stats.dropped += 1;
        return false;
      }
      lastSeen.set(key, t);
      if (lastSeen.size > 500) lastSeen.delete(lastSeen.keys().next().value as string);
      const p = send(event(input)).finally(() => inFlight.delete(p));
      inFlight.add(p);
      return true;
    },
    stats: (): ForwarderStats => ({ ...stats }),
    /** Waits for every send under way (tests, and a clean stop). */
    async flush(): Promise<void> {
      await Promise.all([...inFlight]);
    },
  };
}
export type CrashForwarder = ReturnType<typeof crashForwarder>;
