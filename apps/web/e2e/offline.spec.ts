import { expect, test } from '@playwright/test';
import type { BrowserContext, Page, Route } from '@playwright/test';

/**
 * Offline mode (Q19, F36) in a real browser: download an album, go offline, reload, and the app
 * opens from the service worker, lists only what is downloaded and plays it from the files; then the
 * manual switch in Settings. Jellyfin is a stand-in answered by the browser context (two albums of
 * one song each, the songs short WAV files), so this runs without the demo server.
 */
const JELLYFIN = 'http://jellyfin.e2e';
const CACHE = 'renaissance-shell-v1';

/** Two seconds of a quiet 440 Hz tone, 8 kHz mono 8-bit: a file every browser plays. */
function wav(seconds = 2, rate = 8000): Buffer {
  const samples = seconds * rate;
  const buffer = Buffer.alloc(44 + samples);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + samples, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate, 28);
  buffer.writeUInt16LE(1, 32);
  buffer.writeUInt16LE(8, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples, 40);
  for (let i = 0; i < samples; i++)
    buffer[44 + i] = 128 + Math.round(20 * Math.sin((2 * Math.PI * 440 * i) / rate));
  return buffer;
}
const AUDIO = wav();

const artist = { Id: 'ar1', Name: 'Stand-in Band' };
function song(id: string, name: string, albumId: string, album: string) {
  return {
    Id: id,
    Name: name,
    Type: 'Audio',
    Container: 'wav',
    RunTimeTicks: 2 * 10_000_000,
    IndexNumber: 1,
    AlbumId: albumId,
    Album: album,
    AlbumArtist: artist.Name,
    AlbumArtists: [artist],
    Artists: [artist.Name],
    ArtistItems: [artist],
    MediaStreams: [{ Type: 'Audio', Codec: 'pcm_u8', BitRate: 64_000, SampleRate: 8000 }],
    UserData: { PlayCount: 0, IsFavorite: false },
  };
}
const songs = [
  song('s1', 'Kept Song', 'al1', 'Kept Album'),
  song('s2', 'Streamed Song', 'al2', 'Streamed Album'),
  // Rows below the first on the streamed album, under its menu.
  { ...song('s3', 'Streamed Two', 'al2', 'Streamed Album'), IndexNumber: 2 },
  { ...song('s4', 'Streamed Three', 'al2', 'Streamed Album'), IndexNumber: 3 },
];
const albums = [
  { Id: 'al1', Name: 'Kept Album', Type: 'MusicAlbum', AlbumArtist: artist.Name },
  { Id: 'al2', Name: 'Streamed Album', Type: 'MusicAlbum', AlbumArtist: artist.Name },
].map((a) => ({
  ...a,
  AlbumArtists: [artist],
  ArtistItems: [artist],
  ChildCount: songs.filter((s) => s.AlbumId === a.Id).length,
}));

async function jellyfin(route: Route): Promise<void> {
  const request = route.request();
  const url = new URL(request.url());
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-allow-methods': '*',
    'access-control-expose-headers': '*',
  };
  const reply = (body: unknown) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify(body),
    });
  const items = (list: unknown[]) =>
    reply({ Items: list, TotalRecordCount: list.length, StartIndex: 0 });
  if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
  const path = url.pathname;
  if (path === '/System/Info/Public')
    return reply({ Version: '10.10.7', Id: 'srv-offline', ServerName: 'Stand-in' });
  if (path === '/System/Ping') return route.fulfill({ status: 200, headers: cors, body: 'ok' });
  if (path === '/Users/AuthenticateByName')
    return reply({ User: { Id: 'u-off', Name: 'Sahil' }, AccessToken: 'offline-token' });
  if (path === '/Users/Me') return reply({ Id: 'u-off', Name: 'Sahil' });
  if (path === '/QuickConnect/Enabled') return reply(false);
  if (/\/Download$/.test(path) || path.startsWith('/Audio/')) {
    const id = /\/(?:Items|Audio)\/([^/]+)/.exec(path)?.[1];
    if (!songs.some((s) => s.Id === id)) return route.fulfill({ status: 404, headers: cors });
    return route.fulfill({
      status: 200,
      headers: { ...cors, 'content-type': 'audio/wav', 'content-length': String(AUDIO.length) },
      body: AUDIO,
    });
  }
  if (path.includes('/Images/')) return route.fulfill({ status: 404, headers: cors });
  if (path.startsWith('/Artists')) return items([artist]);
  if (path.endsWith('/Items/Latest')) return reply([]);
  if (request.method() !== 'GET') return route.fulfill({ status: 204, headers: cors });
  const one = /^\/(?:Users\/[^/]+\/)?Items\/([^/]+)$/.exec(path)?.[1];
  if (one) {
    const found = [...songs, ...albums].find((i) => i.Id === one);
    return found ? reply(found) : route.fulfill({ status: 404, headers: cors });
  }
  const types =
    url.searchParams.get('IncludeItemTypes') ?? url.searchParams.get('includeItemTypes');
  const parent = url.searchParams.get('ParentId') ?? url.searchParams.get('parentId');
  if (types?.includes('Audio'))
    return items(parent ? songs.filter((s) => s.AlbumId === parent) : songs);
  if (types?.includes('MusicAlbum')) return items(albums);
  return items([]);
}

async function signIn(context: BrowserContext, page: Page): Promise<void> {
  // The context sees requests the service worker passes on, which the page's own routes miss.
  await context.route(`${JELLYFIN}/**`, jellyfin);
  await page.goto('/sign-in?lang=en&theme=dark');
  await page.getByRole('textbox', { name: 'Server address' }).fill(JELLYFIN);
  await page.getByRole('textbox', { name: 'User name' }).fill('sahil');
  await page.getByLabel('Password').fill('pw');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).not.toHaveURL(/sign-in/);
}

/** Paths the service worker holds. */
function cached(page: Page): Promise<string[]> {
  return page.evaluate(async (name) => {
    const cache = await caches.open(name);
    return (await cache.keys()).map((r) => new URL(r.url).pathname);
  }, CACHE);
}

test('downloads an album, then offline and after a reload lists and plays only what is kept', async ({
  context,
  page,
}) => {
  await signIn(context, page);
  await page.goto('/library?section=tracks&lang=en&theme=dark');
  await expect(page.getByText('4 songs')).toBeVisible({ timeout: 15_000 });

  await page.goto('/album/al1?lang=en&theme=dark');
  await expect(page.getByRole('heading', { level: 1, name: 'Kept Album' })).toBeVisible();
  await page.getByRole('button', { name: 'Download' }).click();
  await expect(page.getByRole('link', { name: 'Downloaded' })).toBeVisible({ timeout: 30_000 });

  // The service worker now keeps the page and the screens that work offline.
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await expect
    .poll(
      async () => {
        const paths = await cached(page);
        return ['/', 'Album-', 'Library-', 'Downloads-', 'OfflineBanner-'].every((part) =>
          paths.some((p) => (part === '/' ? p === '/' : p.includes(part))),
        );
      },
      { timeout: 20_000 },
    )
    .toBe(true);

  // No network at all, then a reload: the app opens from the device. (Chromium bypasses the
  // service worker while requests are routed, so the stand-in goes first.)
  await context.unrouteAll();
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Kept Album' })).toBeVisible({
    timeout: 15_000,
  });
  await expect(
    page.getByRole('status').filter({ hasText: "Can't reach your server" }),
  ).toBeVisible();
  await page.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click();
  const bar = page.getByRole('contentinfo');
  await expect(bar.getByRole('button', { name: 'Pause' })).toBeVisible({ timeout: 15_000 });
  const position = page.getByRole('slider', { name: 'Position' });
  await expect
    .poll(async () => Number(await position.inputValue()), { timeout: 15_000 })
    .toBeGreaterThan(0);

  // The library lists only the downloaded song; the other album's song cannot be played.
  await page.goto('/library?section=tracks&lang=en&theme=dark');
  await expect(page.getByText('1 song')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Play Kept Song' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play Streamed Song' })).toHaveCount(0);
  await page.goto('/album/al2?lang=en&theme=dark');
  await expect(page.getByRole('button', { name: 'Play Streamed Song' })).toBeDisabled();

  // Back online: the browser says so, the server answers the check, the line goes and every song
  // can be played again.
  await context.route(`${JELLYFIN}/**`, jellyfin);
  await context.setOffline(false);
  await expect(page.getByText(/Can't reach your server/)).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Play Streamed Song' })).toBeEnabled();
});

test('the switch in Settings turns offline mode on across a reload and off again', async ({
  context,
  page,
}) => {
  await signIn(context, page);
  await page.goto('/library?section=tracks&lang=en&theme=dark');
  await expect(page.getByText('4 songs')).toBeVisible({ timeout: 15_000 });
  await page.goto('/settings?lang=en&theme=dark');
  const box = page.getByRole('checkbox', { name: /Offline mode/ });
  await box.check();
  const line = page.getByRole('status').filter({ hasText: 'Offline mode is on' });
  await expect(line).toBeVisible();
  // Nothing goes to the server while it is on: not the library, not a check.
  const asked: string[] = [];
  page.on('request', (r) => {
    if (r.url().startsWith(JELLYFIN)) asked.push(r.url());
  });
  await page.reload();
  await expect(line).toBeVisible({ timeout: 15_000 });
  await expect(box).toBeChecked();
  await page.goto('/album/al2?lang=en&theme=dark');
  await expect(page.getByRole('button', { name: 'Play Streamed Song' })).toBeDisabled();
  expect(asked.filter((u) => !u.includes('/Images/'))).toEqual([]);

  // The menu of a dimmed song is drawn whole, over the rows below it, and takes its own clicks.
  await page.getByRole('button', { name: 'More options for Streamed Song' }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  const opacity = await menu.evaluate((el) => {
    let value = 1;
    for (let node: Element | null = el; node; node = node.parentElement)
      value *= Number(getComputedStyle(node).opacity);
    return value;
  });
  expect(opacity).toBe(1);
  await expect(menu.getByRole('menuitem', { name: /Play next/ })).toBeDisabled();
  await expect(menu.getByRole('menuitem', { name: /Add to queue/ })).toBeDisabled();
  await menu.getByRole('menuitem', { name: 'Go to artist' }).click({ timeout: 5_000 });
  await expect(page).toHaveURL(/\/artist\/ar1/);
  await page.goto('/album/al2?lang=en&theme=dark');
  await line.getByRole('button', { name: 'Go online' }).click();
  await expect(line).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Play Streamed Song' })).toBeEnabled();
});

test('with no connection, Home and the kept screens open in English and Gujarati', async ({
  context,
  page,
}) => {
  await signIn(context, page);
  // A fresh page load, so Home's strings were never fetched by this page.
  await page.goto('/album/al1?lang=en&theme=dark');
  await expect(page.getByRole('heading', { level: 1, name: 'Kept Album' })).toBeVisible({
    timeout: 15_000,
  });
  await page.getByRole('button', { name: 'Download' }).click();
  await expect(page.getByRole('link', { name: 'Downloaded' })).toBeVisible({ timeout: 30_000 });
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Kept Album' })).toBeVisible({
    timeout: 15_000,
  });
  await expect
    .poll(
      async () => {
        const paths = await cached(page);
        return ['/gu/home.json', '/en/home.json', '/gu/library.json', 'Library-'].every((part) =>
          paths.some((p) => p.includes(part)),
        );
      },
      { timeout: 20_000 },
    )
    .toBe(true);

  await context.unrouteAll();
  await context.setOffline(true);
  const main = page.getByRole('main');
  await page.goto('/?lang=gu&theme=dark');
  await expect(main.getByRole('heading', { level: 1, name: /શુભ (સવાર|બપોર|સાંજ)/ })).toBeVisible({
    timeout: 15_000,
  });
  await page.goto('/library?section=tracks&lang=gu&theme=dark');
  await expect(main.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 15_000 });
  await page.goto('/?lang=en&theme=dark');
  await expect(
    main.getByRole('heading', { level: 1, name: /Good (morning|afternoon|evening)/ }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(main.getByText('Loading…')).toHaveCount(0);
});
