import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';

import { fakeSessionsServer } from '../src/test/fake-sessions';

/**
 * Play on another Jellyfin app (F57) in a real browser. Jellyfin is a stand-in inside the page: three
 * songs, a silent WAV for every stream, and the Sessions API from `src/test/fake-sessions.ts` with a
 * fake "Living room TV" that obeys play commands. No real device is ever sent a command.
 */
const JELLYFIN = 'http://jellyfin.e2e';
const USER = 'u-e2e';

const songs = [
  { Id: 'song-1', Name: 'First light', Artists: ['Test Band'], RunTimeTicks: 120 * 1e7 },
  { Id: 'song-2', Name: 'Second wind', Artists: ['Test Band'], RunTimeTicks: 150 * 1e7 },
  { Id: 'song-3', Name: 'Third rail', Artists: ['Test Band'], RunTimeTicks: 180 * 1e7 },
];

/** Two minutes of 8 kHz mono 8-bit silence: something the browser can play and seek. */
function silentWav(seconds = 120): Buffer {
  const rate = 8000;
  const data = rate * seconds;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write('data', 36);
  header.writeUInt32LE(data, 40);
  return Buffer.concat([header, Buffer.alloc(data, 128)]);
}

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': '*',
};

function standIn(sessions: ReturnType<typeof fakeSessionsServer>) {
  const wav = silentWav();
  return async (route: Route): Promise<void> => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const reply = (body: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        headers: cors,
        body: JSON.stringify(body),
      });
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (url.pathname.startsWith('/Audio/')) {
      // Byte ranges, or the browser cannot seek.
      const range = /bytes=(\d+)-(\d*)/.exec(request.headers()['range'] ?? '');
      const start = range ? Number(range[1]) : 0;
      const end = range && range[2] ? Number(range[2]) : wav.length - 1;
      return route.fulfill({
        status: range ? 206 : 200,
        headers: {
          ...cors,
          'content-type': 'audio/wav',
          'accept-ranges': 'bytes',
          'content-length': String(end - start + 1),
          ...(range ? { 'content-range': `bytes ${start}-${end}/${wav.length}` } : {}),
        },
        body: wav.subarray(start, end + 1),
      });
    }
    if (url.pathname === '/Sessions' || url.pathname.startsWith('/Sessions/')) {
      if (url.pathname.startsWith('/Sessions/Playing')) return route.fulfill({ status: 204 });
      const raw = request.postData();
      const { status, json } = sessions.handle(
        method,
        url,
        raw ? (JSON.parse(raw) as unknown) : undefined,
      );
      return json === undefined ? route.fulfill({ status, headers: cors }) : reply(json, status);
    }
    if (url.pathname === '/System/Info/Public')
      return reply({ Version: '10.10.7', Id: 'srv-e2e', ServerName: 'E2E' });
    if (url.pathname === '/Users/AuthenticateByName')
      return reply({ User: { Id: USER, Name: 'Sahil' }, AccessToken: 'e2e-token' });
    if (url.pathname === '/Users/Me') return reply({ Id: USER, Name: 'Sahil' });
    if (url.pathname === '/QuickConnect/Enabled') return reply(false);
    if (url.pathname.endsWith('/Items/Latest')) return reply([]);
    const one = /\/Items\/(song-\d)$/.exec(url.pathname);
    if (one) return reply(songItem(songs.find((s) => s.Id === one[1]) ?? songs[0]!));
    if (method !== 'GET') return route.fulfill({ status: 204, headers: cors });
    if (url.pathname === '/Items' && url.searchParams.get('IncludeItemTypes') === 'Audio') {
      return reply({ Items: songs.map(songItem), TotalRecordCount: songs.length, StartIndex: 0 });
    }
    return reply({ Items: [], TotalRecordCount: 0, StartIndex: 0 });
  };
}

function songItem(song: (typeof songs)[number]) {
  return {
    ...song,
    Type: 'Audio',
    Container: 'wav',
    MediaStreams: [{ Type: 'Audio', Codec: 'pcm_u8', SampleRate: 8000 }],
    UserData: { IsFavorite: false, PlayCount: 0 },
  };
}

async function signIn(page: Page, sessions: ReturnType<typeof fakeSessionsServer>): Promise<void> {
  await page.route(`${JELLYFIN}/**`, standIn(sessions));
  await page.goto('/sign-in?lang=en');
  await page.getByRole('textbox', { name: 'Server address' }).fill(JELLYFIN);
  await page.getByRole('textbox', { name: 'User name' }).fill('sahil');
  await page.getByLabel('Password').fill('pw');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).not.toHaveURL(/sign-in/);
}

test('plays on a Jellyfin TV session, controls it, and brings it back here', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const sessions = fakeSessionsServer(songs, USER);
  await signIn(page, sessions);

  // Play the first song here.
  await page.evaluate(() => {
    history.pushState(null, '', '/library?section=tracks');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await page
    .getByRole('button', { name: /^Play First light/ })
    .first()
    .click();
  const bar = page.getByRole('contentinfo');
  await expect(bar.getByRole('button', { name: 'Pause' })).toBeVisible();

  await bar.getByRole('button', { name: 'Play on another device' }).click();
  const menu = page.getByRole('menu', { name: 'Play on another device' });
  await expect(menu.getByRole('menuitem')).toHaveCount(1);
  await menu.getByRole('menuitem', { name: /Living room TV/ }).click();

  const remote = page.getByRole('contentinfo', { name: 'Playing on Living room TV' });
  await expect(remote).toBeVisible();
  await expect(remote.getByText('First light')).toBeVisible();
  const play = sessions.calls.find((c) => c.path === '/Sessions/s-tv/Playing');
  expect(play?.query).toMatchObject({
    PlayCommand: 'PlayNow',
    ItemIds: 'song-1,song-2,song-3',
    StartIndex: '0',
  });
  // Nothing plays here meanwhile.
  expect(
    await page.evaluate(() => [...document.querySelectorAll('audio')].every((a) => a.paused)),
  ).toBe(true);

  await remote.getByRole('button', { name: 'Next' }).click();
  await expect(remote.getByText('Second wind')).toBeVisible();
  await remote.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(remote.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  expect(sessions.calls.map((c) => c.path)).toContain('/Sessions/s-tv/Playing/Pause');
  await remote.getByRole('slider', { name: 'Volume' }).fill('30');
  await expect
    .poll(() => (sessions.tv()['PlayState'] as { VolumeLevel: number }).VolumeLevel)
    .toBe(30);

  sessions.advance(40);
  await expect(remote.getByRole('slider', { name: 'Position' })).toHaveAttribute(
    'aria-valuetext',
    /^0:40 /,
  );
  await remote.getByRole('button', { name: 'Play here' }).click();
  const here = page.getByRole('contentinfo');
  await expect(here.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await expect(here.getByText('Second wind')).toBeVisible();
  // Picked up at the TV's position, not from the start.
  await expect(here.getByRole('slider', { name: 'Position' })).toHaveAttribute(
    'aria-valuetext',
    /^0:4\d \//,
  );
});
