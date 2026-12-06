/**
 * slskd (Soulseek) client: search, enqueue a download, read transfer state. Every write is skipped
 * and logged when `dryRun` is on; searches always run (they change nothing).
 */
import { HttpError, httpJson, sleep } from '../http.js';
import type { Fetch } from '../http.js';
import type { Logger } from '../log.js';
import type { Candidate } from './rank.js';

export interface SlskdFile {
  filename: string;
  size: number;
  extension?: string;
  bitRate?: number;
  length?: number;
  isLocked?: boolean;
}

export interface SlskdResponse {
  username: string;
  hasFreeUploadSlot: boolean;
  uploadSpeed: number;
  queueLength: number;
  files: SlskdFile[];
  lockedFiles?: SlskdFile[];
}

export interface SlskdSearch {
  id: string;
  state: string;
  isComplete?: boolean;
  fileCount?: number;
  responseCount?: number;
}

export interface SlskdTransfer {
  id?: string;
  filename: string;
  size: number;
  state: string;
  bytesTransferred?: number;
  exception?: string;
}

export interface SearchOptions {
  timeoutMs?: number;
  /** True once these responses, `elapsedMs` into the search, need no more waiting. */
  enough?: (responses: readonly SlskdResponse[], elapsedMs: number) => boolean;
  signal?: AbortSignal;
}

export interface SlskdClient {
  /**
   * Runs a search to completion (or the timeout) and returns every response. With `enough`, the
   * responses so far are checked as they arrive and the search is stopped once they are enough;
   * an aborted `signal` stops it too. Either way the responses so far are returned.
   */
  search(text: string, options?: SearchOptions): Promise<SlskdResponse[]>;
  enqueue(username: string, files: { filename: string; size: number }[]): Promise<void>;
  transfers(username: string): Promise<SlskdTransfer[]>;
  /**
   * Cancels a transfer that is still going and removes its record, so a failed attempt leaves
   * nothing behind in slskd's list (functionality S). Best effort: a record already gone is fine.
   */
  remove(username: string, transferId: string): Promise<void>;
}

export function toCandidates(responses: readonly SlskdResponse[]): Candidate[] {
  const out: Candidate[] = [];
  for (const r of responses) {
    for (const f of r.files ?? []) {
      const c: Candidate = {
        username: r.username,
        filename: f.filename,
        size: f.size,
        hasFreeUploadSlot: r.hasFreeUploadSlot,
        queueLength: r.queueLength,
        uploadSpeed: r.uploadSpeed,
      };
      if (f.extension !== undefined) c.extension = f.extension;
      if (f.bitRate !== undefined) c.bitRate = f.bitRate;
      if (f.length !== undefined) c.length = f.length;
      if (f.isLocked !== undefined) c.isLocked = f.isLocked;
      out.push(c);
    }
  }
  return out;
}

export const SEARCH_TIMEOUT_MS = 12_000;
/** How often a running search is looked at (state, and new responses for `enough`). */
export const SEARCH_POLL_MS = 500;
/** Waits for a free search slot when slskd answers 429: up to 20 x 1.5 s. */
export const SEARCH_SLOT_TRIES = 20;
export const SEARCH_SLOT_WAIT_MS = 1_500;
/** The longest a search may wait in slskd's queue before it is given up as empty. */
export const SEARCH_QUEUE_CAP_MS = 120_000;

export function slskdClient(options: {
  url: string;
  apiKey: string;
  dryRun?: boolean;
  log: Logger;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
}): SlskdClient {
  const doFetch = options.fetch ?? fetch;
  const wait = options.sleep ?? sleep;
  const headers = { 'x-api-key': options.apiKey };
  const api = `${options.url}/api/v0`;

  return {
    async search(text, opts: SearchOptions = {}) {
      const timeout = opts.timeoutMs ?? SEARCH_TIMEOUT_MS;
      // slskd answers 429 while too many searches are running (the pipeline starts every wording
      // at once): wait for a slot instead of failing the request.
      const start = () =>
        httpJson<SlskdSearch>(
          'slskd',
          `${api}/searches`,
          {
            method: 'POST',
            headers,
            body: {
              searchText: text,
              searchTimeout: timeout,
              filterResponses: true,
              responseLimit: 250,
              fileLimit: 10_000,
            },
            okStatuses: [429],
          },
          doFetch,
        );
      let started = await start();
      for (let i = 0; i < SEARCH_SLOT_TRIES && started.status === 429; i++) {
        await wait(SEARCH_SLOT_WAIT_MS);
        started = await start();
      }
      if (started.status === 429)
        throw new HttpError('slskd', 429, 'slskd answered 429 on /api/v0/searches');
      const id = started.body.id;
      // slskd runs a couple of searches at a time and queues the rest: the search's own timeout
      // starts when it leaves the queue, so the wait does too (2026-12-05: every wording of a
      // request gave up while still Queued and reported 0 files). The queue wait has its own cap.
      const startedAt = Date.now();
      const queueCap = startedAt + SEARCH_QUEUE_CAP_MS;
      let deadline = startedAt + timeout + 8_000;
      /** When the search left slskd's queue: `enough` is told the time it has really been running. */
      let runningSince = startedAt;
      let state = started.body.state;
      let seen = 0;
      let stopped = false;
      const readResponses = async () =>
        (
          await httpJson<SlskdResponse[]>(
            'slskd',
            `${api}/searches/${id}/responses`,
            { headers },
            doFetch,
          )
        ).body;
      while (!state.startsWith('Completed') && Date.now() < deadline) {
        if (opts.signal?.aborted) break;
        await wait(opts.enough ? SEARCH_POLL_MS : 1_000);
        if (opts.signal?.aborted) break;
        const current = await httpJson<SlskdSearch>(
          'slskd',
          `${api}/searches/${id}`,
          { headers },
          doFetch,
        );
        state = current.body.state;
        const queued = /^(Queued|Requested|None)\b/.test(state);
        if (queued && Date.now() < queueCap) {
          deadline = Math.max(deadline, Date.now() + timeout + 8_000);
          runningSince = Date.now();
        }
        const count = current.body.responseCount ?? 0;
        if (opts.enough && count > seen && !state.startsWith('Completed')) {
          seen = count;
          const so = await readResponses();
          if (opts.enough(so, Date.now() - runningSince)) break;
        }
      }
      if (!state.startsWith('Completed')) {
        // Enough already, or nobody wants the rest: stop the search on the network (best effort;
        // the responses so far stay readable).
        stopped = true;
        await httpJson(
          'slskd',
          `${api}/searches/${id}`,
          { method: 'PUT', headers, okStatuses: [404, 409] },
          doFetch,
        ).catch(() => undefined);
      }
      const responses = { body: await readResponses() };
      options.log.info(
        {
          query: text,
          state,
          responses: responses.body.length,
          ms: Date.now() - startedAt,
          ...(stopped ? { stoppedEarly: true } : {}),
        },
        'slskd search finished',
      );
      // The search list in slskd would otherwise grow by every query ever tried; best effort.
      try {
        await httpJson(
          'slskd',
          `${api}/searches/${id}`,
          {
            method: 'DELETE',
            headers,
            okStatuses: [404],
          },
          doFetch,
        );
      } catch (error) {
        options.log.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'slskd search not deleted',
        );
      }
      return responses.body;
    },

    async enqueue(username, files) {
      if (options.dryRun) {
        options.log.info(
          { dryRun: true, username, files: files.map((f) => f.filename) },
          'would POST slskd transfers/downloads',
        );
        return;
      }
      await httpJson(
        'slskd',
        `${api}/transfers/downloads/${encodeURIComponent(username)}`,
        { method: 'POST', headers, body: files, okStatuses: [201] },
        doFetch,
      );
      options.log.info({ username, files: files.length }, 'slskd download enqueued');
    },

    async remove(username, transferId) {
      const path = `transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(transferId)}`;
      if (options.dryRun) {
        options.log.info({ dryRun: true, username, transferId }, `would DELETE slskd ${path}`);
        return;
      }
      await httpJson(
        'slskd',
        `${api}/${path}?remove=true`,
        { method: 'DELETE', headers, okStatuses: [204, 404] },
        doFetch,
      );
      options.log.info({ username, transferId }, 'slskd transfer removed');
    },

    async transfers(username) {
      if (options.dryRun) return [];
      const res = await httpJson<{ directories?: { files: SlskdTransfer[] }[] }>(
        'slskd',
        `${api}/transfers/downloads/${encodeURIComponent(username)}`,
        { headers, okStatuses: [404] },
        doFetch,
      );
      return (res.body?.directories ?? []).flatMap((d) => d.files ?? []);
    },
  };
}
