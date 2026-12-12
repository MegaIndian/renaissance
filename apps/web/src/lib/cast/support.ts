/**
 * Whether this browser can cast (F51): Chrome or Edge on a computer or Android, on a secure page
 * (https or localhost), the only places the Cast sender works. Kept tiny: it is all of casting
 * that the shell carries; the button, the SDK and the rest load only where this is true.
 */
export function castSupported(
  userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent,
  scope: { chrome?: unknown; isSecureContext?: boolean } = typeof window === 'undefined'
    ? {}
    : (window as { chrome?: unknown; isSecureContext?: boolean }),
): boolean {
  if (!scope.chrome || !scope.isSecureContext) return false;
  if (/CriOS|EdgiOS|iPhone|iPad|OPR\/|SamsungBrowser|Firefox|FxiOS/.test(userAgent)) return false;
  return /\b(Chrome|Edg)\/\d/.test(userAgent);
}
