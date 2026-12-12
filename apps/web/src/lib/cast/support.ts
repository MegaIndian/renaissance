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
