/**
 * The Requests tab's words for a request (F63), framework-free so both apps word it the same way.
 * The hub fails a request with a machine-readable `reason` (`apps/hub/src/fetch/pipeline.ts`); the
 * person reads one of a few plain sentences instead, and the code stays in the advanced "What
 * happened" panel.
 */
import type { MusicRequest, RequestProgress, RequestStatus } from './hub';

/** The plain-words families a hub failure code falls into; each is one catalog key. */
export const REQUEST_FAILURES = [
  /** Soulseek had no copy of the song (or none that was the song), or Lidarr found none in time. */
  'nobodySharing',
  /** The transfer broke off, or the hub restarted in the middle. */
  'downloadStopped',
  /** The file arrived but Lidarr would not file it, or the artist or album could not be set up. */
  'couldNotAdd',
  /** MusicBrainz has no such recording or album. */
  'notInCatalogue',
  /** MusicBrainz or Soulseek was not answering for a while. */
  'busy',
  /** The hub has no Lidarr or slskd to fetch with. */
  'notConfigured',
  /** Anything else, a code this build does not know included. */
  'other',
] as const;
export type RequestFailure = (typeof REQUEST_FAILURES)[number];

const FAILURE_BY_CODE: ReadonlyMap<string, RequestFailure> = new Map(
  Object.entries({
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
  } satisfies Record<string, RequestFailure>),
);

/** The plain-words family for a hub failure code; `other` for none or an unknown one. */
export function requestFailure(reason: string | undefined): RequestFailure {
  return (reason && FAILURE_BY_CODE.get(reason)) || 'other';
}

/** Statuses the pipeline is still working on. */
export const ACTIVE_REQUEST_STATUSES: readonly RequestStatus[] = [
  'requested',
  'finding',
  'downloading',
  'importing',
];

export function isActiveRequest(status: RequestStatus): boolean {
  return ACTIVE_REQUEST_STATUSES.includes(status);
}

/** A failed or cancelled request can be run again (the hub's `POST /requests/:id/retry`). */
export function canRetryRequest(status: RequestStatus): boolean {
  return status === 'failed' || status === 'cancelled';
}

/** Nothing has been downloaded yet, so the hub still accepts a cancel. */
export function canCancelRequest(status: RequestStatus): boolean {
  return status === 'requested' || status === 'finding';
}

/** Progress as a whole percentage, 0 to 100; 0 when the total is not known yet. */
export function requestPercent(progress: RequestProgress): number {
  if (progress.total <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((progress.done / progress.total) * 100)));
}

/**
 * The progress a card shows, or nothing: a download's percentage, or an album's songs while Lidarr
 * looks (it stays `finding` then). A total of 0 is never shown ("0 of 0").
 */
export function visibleProgress(
  status: RequestStatus,
  progress: RequestProgress | undefined,
): RequestProgress | undefined {
  if (!progress || progress.total <= 0) return undefined;
  if (status === 'downloading') return progress;
  if (status === 'finding' && progress.unit === 'songs') return progress;
  return undefined;
}

/**
 * Of two copies of the same request, the one to keep: the later `updatedAt`, so an older answer
 * never covers a newer one (the stream can say Failed before the HTTP answer to the add or retry
 * that started it arrives). On the same instant the copy with more steps is the later one; still
 * equal, the incoming copy wins.
 */
export function newerRequest(
  current: MusicRequest | undefined,
  incoming: MusicRequest,
): MusicRequest {
  if (!current) return incoming;
  const a = Date.parse(current.updatedAt);
  const b = Date.parse(incoming.updatedAt);
  if (a !== b) return b > a ? incoming : current;
  return current.steps.length > incoming.steps.length ? current : incoming;
}
