/**
 * The network class for the playback policy (F27). Chrome exposes `navigator.connection`; where it
 * is absent (Safari, the iPhone included) the browser is treated as Wi-Fi, so songs play as they
 * are stored instead of through a transcode that takes half a second or more to start (speed pass,
 * 2026-12-05; before it a phone was `unknown` and capped like cellular). Settings can pin either
 * class: Cellular brings the 320 kbps cap back.
 */
import type { NetworkClass, Settings } from '@renaissance/core';

interface Connection {
  type?: string;
  effectiveType?: string;
}

function connection(): Connection | undefined {
  return (navigator as Navigator & { connection?: Connection }).connection;
}

export function detectNetwork(
  conn: Connection | undefined = connection(),
  coarsePointer: boolean = typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches,
  online: boolean = typeof navigator === 'undefined' ? true : navigator.onLine,
): NetworkClass {
  if (!online) return 'offline';
  if (conn?.type) {
    if (conn.type === 'wifi' || conn.type === 'ethernet') return 'wifi';
    if (conn.type === 'cellular') return 'cellular';
    if (conn.type === 'none') return 'offline';
  }
  if (conn?.effectiveType && conn.effectiveType !== '4g') return 'cellular';
  void coarsePointer;
  return 'wifi';
}

export function networkFor(settings: Pick<Settings, 'network'>): NetworkClass {
  if (settings.network === 'wifi') return 'wifi';
  if (settings.network === 'cellular') return 'cellular';
  return detectNetwork();
}
