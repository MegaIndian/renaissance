import type { ClientErrorReport } from '@renaissance/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { crashConsent, setCrashConsent } from './crash-consent';
import { reportError, setErrorSender } from './errors';

describe('crash reports are shared only after a yes on this device (F71)', () => {
  afterEach(() => {
    setErrorSender(null);
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('is unasked until answered, and an undo forgets the answer', () => {
    expect(crashConsent()).toBeNull();
    setCrashConsent('errors');
    expect(crashConsent()).toBe('errors');
    setCrashConsent(null);
    expect(crashConsent()).toBeNull();
    localStorage.setItem('renaissance.crashReports', 'yes please');
    expect(crashConsent()).toBeNull();
  });

  it('marks nothing shared before consent, and only what happens after it', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sent: ClientErrorReport[] = [];
    setErrorSender(async (report) => void sent.push(report));

    reportError('playback', 'before any answer');
    setCrashConsent('off');
    reportError('playback', 'after no thanks');
    setCrashConsent('errors');
    reportError('playback', 'after yes');
    setCrashConsent('playing');
    reportError('sample', 'after include what was playing');
    await vi.advanceTimersByTimeAsync(2000);

    const entries = sent.flatMap((r) => r.entries);
    expect(entries.map((e) => [e.message, e.share])).toEqual([
      ['before any answer', undefined],
      ['after no thanks', undefined],
      ['after yes', 'errors'],
      ['after include what was playing', 'playing'],
    ]);
  });

  it('shares nothing when storage is refused', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(() => setCrashConsent('errors')).not.toThrow();
    expect(crashConsent()).toBeNull();
  });
});
