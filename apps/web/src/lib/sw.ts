/**
 * The service worker (public/sw.js) keeps this player's page and scripts on the device, so a returning
 * visit paints without a round trip (speed pass, 2026-12-05). Built copies only: the dev server's
 * modules change on every save. A page from an older build that asks for a script the server no
 * longer has reloads once, which fetches the new build.
 */
const RELOADED_KEY = 'renaissance.reloadedForBuild';

export function registerShellCache(): void {
  if (!import.meta.env.PROD || typeof navigator === 'undefined' || !('serviceWorker' in navigator))
    return;
  window.addEventListener('vite:preloadError', (event) => {
    // Once a minute at most, so a script that is really gone cannot reload the page in a loop, and
    // a tab that stays open through several builds recovers from each.
    try {
      const last = Number(sessionStorage.getItem(RELOADED_KEY) ?? 0);
      if (Date.now() - last < 60_000) return;
      sessionStorage.setItem(RELOADED_KEY, String(Date.now()));
    } catch {
      return;
    }
    event.preventDefault();
    window.location.reload();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}
