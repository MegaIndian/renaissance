/**
 * An import's missing songs asked for in one tap (F62). The rows go to the hub in calls of up to
 * 100 (`POST /requests/batch`), in CSV order, tagged with the import's playlist; each row then follows
 * its request in the hub's request store, the same one the Requests tab and the search box read, so
 * its pill moves as the event stream reports. Only the import page loads this module.
 */
import type { MusicRequest, RequestStatus } from '@renaissance/core';
import { batches, sendRequestBatch } from '@renaissance/core/request-batch';
import type {
  MissingRequest,
  RequestBatchResult,
  RequestSource,
} from '@renaissance/core/request-batch';
import type { TFunction } from 'i18next';

import { hubStore, requestsStore } from './hub';
import { sessionStore } from './session';
import { toast } from './toast';

/** What happened to one missing row after the tap. */
export type MissingRowState =
  | { kind: 'sending' }
  | { kind: 'requested'; requestId: string }
  /** Already asked for (by this profile or anyone in the house): this profile now watches it. */
  | { kind: 'onItsWay'; requestId: string }
  /** The server had it after all; it went into the playlist at once. */
  | { kind: 'already' }
  /** The hub did not take it (away, or refused the call). */
  | { kind: 'notSent' };

/** By the row's CSV index. */
export type MissingStates = ReadonlyMap<number, MissingRowState>;

function stateFor(result: RequestBatchResult | undefined): MissingRowState {
  if (!result) return { kind: 'notSent' };
  if (result.kind === 'already') return { kind: 'already' };
  return { kind: result.kind, requestId: result.request.id };
}

/**
 * Sends the rows, a call at a time, reporting each row's state as its call answers. Toasts what
 * happened once, with an Undo that cancels the requests this tap made (not the ones it only joined).
 */
export async function requestMissing(
  rows: readonly MissingRequest[],
  source: RequestSource,
  t: TFunction,
  onChange: (states: MissingStates) => void,
): Promise<MissingStates> {
  const states = new Map<number, MissingRowState>(
    rows.map((row) => [row.index, { kind: 'sending' }]),
  );
  onChange(new Map(states));
  const client = hubStore.get().client;
  const token = sessionStore.get().session?.token;
  const made: string[] = [];
  let sent = 0;
  let failed = !client || !token;
  for (const chunk of batches(rows)) {
    let results: RequestBatchResult[] = [];
    if (!failed && client && token) {
      try {
        results = (
          await sendRequestBatch(
            { url: client.url, token },
            { source, items: chunk.map((row) => row.request) },
          )
        ).results;
        putRequests(results.flatMap((r) => ('request' in r ? [r.request] : [])));
      } catch {
        // The rest of the list is not sent either: the hub is away or refused the batch.
        failed = true;
      }
    }
    chunk.forEach((row, i) => {
      const state = stateFor(results[i]);
      if (state.kind !== 'notSent') sent++;
      if (state.kind === 'requested') made.push(state.requestId);
      states.set(row.index, state);
    });
    onChange(new Map(states));
  }
  if (sent > 0)
    toast(
      t('import.request.toast', { count: sent }),
      made.length > 0 ? { undo: () => void undoRequests(made, t) } : {},
    );
  if (failed) toast(t('import.request.toastFailed'), { tone: 'danger' });
  return states;
}

function putRequests(requests: readonly MusicRequest[]): void {
  if (requests.length === 0) return;
  requestsStore.set((current) => {
    const next = new Map(current);
    for (const request of requests) next.set(request.id, request);
    return next;
  });
}

/** The Undo: cancels each request the tap made; one that already started downloading carries on. */
async function undoRequests(ids: readonly string[], t: TFunction): Promise<void> {
  const client = hubStore.get().client;
  if (!client) return;
  for (const id of ids) {
    try {
      putRequests([await client.cancelRequest(id)]);
    } catch {
      /* too late, or gone: that one carries on */
    }
  }
  toast(t('import.request.toastUndone'));
}

/** Hub failure codes in the plain-words families the Requests tab uses (F63). */
const FAILURES: Readonly<Record<string, string>> = {
  no_results: 'nobodySharing',
  no_candidates: 'nobodySharing',
  not_found_in_time: 'nobodySharing',
  download_failed: 'downloadStopped',
  interrupted: 'downloadStopped',
  import_failed: 'couldNotAdd',
  track_unmapped: 'couldNotAdd',
  lidarr_artist: 'couldNotAdd',
  lidarr_album: 'couldNotAdd',
  catalogue_miss: 'notInCatalogue',
  catalogue_busy: 'busy',
  soulseek_quiet: 'busy',
  not_configured: 'notConfigured',
};

/** What a missing row shows after the tap: a status pill and a short line, either of them empty. */
export interface MissingRowView {
  status?: RequestStatus;
  line?: string;
  tone?: 'muted' | 'danger';
}

export function missingRowView(
  state: MissingRowState | undefined,
  requests: ReadonlyMap<string, MusicRequest>,
  t: TFunction,
): MissingRowView {
  if (!state) return {};
  switch (state.kind) {
    case 'sending':
      return { line: t('import.request.sending'), tone: 'muted' };
    case 'notSent':
      return { line: t('import.request.notSent'), tone: 'danger' };
    case 'already':
      return { status: 'ready', line: t('import.request.already'), tone: 'muted' };
    case 'requested':
    case 'onItsWay': {
      const request = requests.get(state.requestId);
      const status = request?.status ?? 'requested';
      const view: MissingRowView = { status, tone: 'muted' };
      if (status === 'failed') {
        view.line = t(`requests.failure.${FAILURES[request?.reason ?? ''] ?? 'other'}`);
        view.tone = 'danger';
      } else if (state.kind === 'onItsWay' && status !== 'ready' && status !== 'cancelled')
        view.line = t('import.request.onItsWay');
      return view;
    }
  }
}
