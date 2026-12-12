/**
 * Which kind of server answers at an address (F6, ADR 0029): Jellyfin's `/System/Info/Public` and
 * Subsonic's `/rest/ping.view` are asked at once; Jellyfin wins when both answer. Neither call needs
 * a sign-in. Small on purpose: it is in the app shell, the Subsonic adapter is not.
 */
import type { ServerKind } from './models';
import { UnreachableError } from './server-adapter';
import { trimTrailingSlashes } from './url';

export interface DetectOptions {
  fetch?: typeof fetch;
  /** Milliseconds before both probes are abandoned. */
  timeout?: number;
  signal?: AbortSignal;
}

/** The Subsonic API version Renaissance speaks; every server named in F6 answers it. */
export const SUBSONIC_API_VERSION = '1.16.1';

type Probe = 'kind' | 'other' | 'unreachable';

/**
 * Either signal aborting aborts the result: `AbortSignal.any` where the runtime has it (Safari 17.4
 * and up), linked by hand where it does not, so neither the caller's signal nor the timeout is lost.
 */
export function anySignal(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = signals.filter((s): s is AbortSignal => !!s);
  if (present.length <= 1) return present[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(present);
  const controller = new AbortController();
  for (const each of present) {
    if (each.aborted) controller.abort(each.reason);
    else each.addEventListener('abort', () => controller.abort(each.reason), { once: true });
  }
  return controller.signal;
}

async function probe(
  doFetch: typeof fetch,
  url: string,
  signal: AbortSignal | undefined,
  recognise: (body: unknown) => boolean,
): Promise<Probe> {
  let response: Response;
  try {
    response = await doFetch(url, {
      headers: { Accept: 'application/json' },
      ...(signal ? { signal } : {}),
    });
  } catch {
    return 'unreachable';
  }
  try {
    return recognise(JSON.parse(await response.text())) ? 'kind' : 'other';
  } catch {
    return 'other';
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * `jellyfin` or `subsonic` for the server at `baseUrl`. Throws `UnreachableError` when nothing
 * answers at all, and a plain `Error` when something answers but is neither (a web page, a proxy's
 * 404): callers treat both as "not this address".
 */
export async function detectServerKind(
  baseUrl: string,
  options: DetectOptions = {},
): Promise<ServerKind> {
  const base = trimTrailingSlashes(baseUrl);
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const timer =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(options.timeout ?? 6_000)
      : undefined;
  const signal = anySignal(options.signal, timer);
  const ping = new URL(`${base}/rest/ping.view`);
  ping.searchParams.set('f', 'json');
  ping.searchParams.set('v', SUBSONIC_API_VERSION);
  ping.searchParams.set('c', 'Renaissance');
  const jellyfinProbe = probe(
    doFetch,
    `${base}/System/Info/Public`,
    signal,
    (body) =>
      isObject(body) && (typeof body['Version'] === 'string' || typeof body['Id'] === 'string'),
  );
  const subsonicProbe = probe(
    doFetch,
    ping.toString(),
    signal,
    (body) => isObject(body) && isObject(body['subsonic-response']),
  );
  // Both are asked at once; Jellyfin answering settles it without waiting for the other probe.
  const jellyfin = await jellyfinProbe;
  if (jellyfin === 'kind') return 'jellyfin';
  const subsonic = await subsonicProbe;
  if (subsonic === 'kind') return 'subsonic';
  if (jellyfin === 'unreachable' && subsonic === 'unreachable') {
    throw new UnreachableError('/System/Info/Public', timer?.aborted ? 'timeout' : 'network');
  }
  throw new Error(`Neither Jellyfin nor Subsonic answered at ${base}`);
}
