/**
 * The service worker (public/sw.js) keeps this player's page and scripts on the device, so a returning
 * visit paints without a round trip (speed pass, 2026-12-05). Built copies only: the dev server's
 * modules change on every save. A page from an older build that asks for a script the server no
 * longer has reloads once, which fetches the new build.
 */
export function registerShellCache(): void {
  if (!import.meta.env.PROD || typeof navigator === 'undefined' || !('serviceWorker' in navigator))
    return;
  window.addEventListener('vite:preloadError', (event) => {
    try {
      if (sessionStorage.getItem('renaissance.reloadedForBuild')) return;
      sessionStorage.setItem('renaissance.reloadedForBuild', '1');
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
