/**
 * What the browser says about this site's storage (`navigator.storage.estimate()` and
 * `persisted()`), for the Downloads screen and Settings > Downloads (F34, F35).
 */
import type { StorageEstimate } from '@renaissance/core';
import { useEffect, useState } from 'react';

/** What the browser says about this site's storage; `null` until it answers or when it cannot. */
export function useStorageEstimate(): {
  estimate: StorageEstimate | null;
  persisted: boolean | null;
  refresh: () => void;
} {
  const [estimate, setEstimate] = useState<StorageEstimate | null>(null);
  const [persisted, setPersisted] = useState<boolean | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
    storage
      ?.estimate?.()
      .then((e) => live && setEstimate(e))
      .catch(() => undefined);
    storage
      ?.persisted?.()
      .then((p) => live && setPersisted(p))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [tick]);
  return { estimate, persisted, refresh: () => setTick((n) => n + 1) };
}
