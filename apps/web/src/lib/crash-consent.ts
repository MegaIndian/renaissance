/**
 * This device's answer to "send crash reports" (F71, ADR 0025), asked once in Settings. Unset until
 * the person answers; nothing is shared before then. `errors`: problems may go on, scrubbed, from the
 * hub to the error service it is set up with. `playing`: the same, keeping the song's name.
 */
export type CrashConsent = 'off' | 'errors' | 'playing';

const KEY = 'renaissance.crashReports';

export function crashConsent(): CrashConsent | null {
  try {
    const value = localStorage.getItem(KEY);
    return value === 'off' || value === 'errors' || value === 'playing' ? value : null;
  } catch {
    return null;
  }
}

/** Null forgets the answer (an undo of the first one), so the question is asked again. */
export function setCrashConsent(value: CrashConsent | null): void {
  try {
    if (value === null) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, value);
  } catch {
    /* storage refused: nothing is kept, so nothing is shared */
  }
}
