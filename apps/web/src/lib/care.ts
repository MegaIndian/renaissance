/**
 * Library care (F83) through the hub, admins only. Loaded with Settings and the care screen, never
 * the shell. The hub holds the findings, does the writes on Jellyfin and keeps what each fix
 * replaced; this side asks and words the answers.
 */
import { CareAnswer, CareLogEntry, CareRecord, CareSummary } from '@renaissance/core/care';
import type { CareSummary as CareSummaryT } from '@renaissance/core/care';
import { useQuery } from '@tanstack/react-query';

import { hubStore, hubUrl } from './hub';
import { sessionStore } from './session';
import { useStoreValue } from './useStore';

/** A refused call: `admins` (403), `away` (no hub or no answer), or the hub's own code. */
export class CareCallError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(status: number, code: string) {
    super(code);
    this.name = 'CareCallError';
    this.status = status;
    this.code = code;
  }
}

export type CareAction = 'apply' | 'undo' | 'ignore' | 'restore';

function where(): { base: string; token: string } {
  const token = sessionStore.get().session?.token;
  if (!token) throw new CareCallError(401, 'away');
  return { base: hubStore.get().client?.url ?? hubUrl(), token };
}

async function call<T>(
  schema: { parse(value: unknown): T },
  method: 'GET' | 'POST',
  path: string,
): Promise<T> {
  const { base, token } = where();
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      headers: { accept: 'application/json', authorization: `Bearer ${token}` },
    });
  } catch {
    throw new CareCallError(0, 'away');
  }
  if (!res.ok) {
    let code = res.status === 403 ? 'admins' : 'failed';
    try {
      const body = (await res.json()) as { error?: unknown };
      if (res.status !== 403 && typeof body.error === 'string') code = body.error;
    } catch {
      /* not JSON: the status decides */
    }
    throw new CareCallError(res.status, code);
  }
  return schema.parse(await res.json());
}

export const careApi = {
  load: () => call(CareAnswer, 'GET', '/care'),
  summary: () => call(CareSummary, 'GET', '/care/summary'),
  scan: () => call(CareAnswer.pick({ scan: true }), 'POST', '/care/scan'),
  log: (limit = 100) => call(CareLogEntry.array(), 'GET', `/care/log?limit=${limit}`),
  act: (id: string, action: CareAction) =>
    call(CareRecord, 'POST', `/care/findings/${encodeURIComponent(id)}/${action}`),
};

/**
 * The summary for Settings' entry: null until the hub answers, and for anyone it refuses (only an
 * admin sees the entry at all).
 */
export function useCareSummary(): CareSummaryT | null {
  const token = useStoreValue(sessionStore).session?.token;
  const hub = useStoreValue(hubStore);
  const query = useQuery({
    queryKey: ['care', 'summary', token],
    queryFn: () => careApi.summary(),
    enabled: !!token && hub.status !== 'unreachable',
    retry: false,
  });
  return query.data ?? null;
}
