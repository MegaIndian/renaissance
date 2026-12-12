/**
 * Whether this browser can cast (F51): Chrome or Edge on a computer or Android, on a secure page
 * (https or localhost), the only places the Cast sender works. Kept tiny: it is all of casting
 * that the shell carries besides the button; the SDK and the rest load on the first press.
 * `insecure` is Chrome or Edge on a plain-http address.
 */
export function castSupport(
  userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent,
  scope: { chrome?: unknown; isSecureContext?: boolean } = typeof window === 'undefined'
    ? {}
    : (window as { chrome?: unknown; isSecureContext?: boolean }),
): 'yes' | 'browser' | 'insecure' {
  if (!scope.chrome) return 'browser';
  if (/CriOS|EdgiOS|iPhone|iPad|OPR\/|SamsungBrowser|Firefox|FxiOS/.test(userAgent))
    return 'browser';
  if (!/\b(Chrome|Edg)\/\d/.test(userAgent)) return 'browser';
  return scope.isSecureContext ? 'yes' : 'insecure';
}

export function castSupported(): boolean {
  return castSupport() === 'yes';
}

const CASTING_KEY = 'renaissance.casting';

/** Kept across a reload: this page was casting when it went away, so the next load rejoins. */
export function rememberCasting(casting: boolean): void {
  try {
    if (casting) localStorage.setItem(CASTING_KEY, '1');
    else localStorage.removeItem(CASTING_KEY);
  } catch {
    // No storage (a private window): a reload then shows the TV as a choice again.
  }
}

export function castWasOn(): boolean {
  try {
    return localStorage.getItem(CASTING_KEY) === '1';
  } catch {
    return false;
  }
}
