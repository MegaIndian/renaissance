import type { ScrobbleErrorCode, ScrobbleService } from '@renaissance/core/scrobble';

/**
 * A send that failed, with what the queue does about it: `reconnect` pauses the account until it
 * is connected again, `rejected` drops the scrobble, the rest retry with backoff. The message names
 * the service and a status or code, never a token or a key.
 */
export class ScrobbleSendError extends Error {
  readonly service: ScrobbleService;
  readonly code: ScrobbleErrorCode;
  constructor(service: ScrobbleService, code: ScrobbleErrorCode, message: string) {
    super(message);
    this.name = 'ScrobbleSendError';
    this.service = service;
    this.code = code;
  }
}

export function asSendError(service: ScrobbleService, error: unknown): ScrobbleSendError {
  if (error instanceof ScrobbleSendError) return error;
  return new ScrobbleSendError(
    service,
    'failed',
    error instanceof Error ? error.message : String(error),
  );
}
