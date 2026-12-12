import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { createFakeSubsonic } from '../../../packages/core/test/subsonic-fake';

/**
 * A Subsonic server end to end (F6): sign in, browse, play, favourite, make a playlist, all against
 * an HTTP Subsonic server answering in Navidrome's shapes with self-made tones for audio. It runs in
 * this process on a free port, so the test needs no Docker; with a real Navidrome, set
 * RENAISSANCE_SUBSONIC_URL, RENAISSANCE_SUBSONIC_USER and RENAISSANCE_SUBSONIC_PASSWORD and the same
 * steps run there instead (they then check the app, not the server's state).
 */
const realUrl = process.env['RENAISSANCE_SUBSONIC_URL'];
const user = realUrl ? (process.env['RENAISSANCE_SUBSONIC_USER'] ?? '') : 'demo';
const password = realUrl ? (process.env['RENAISSANCE_SUBSONIC_PASSWORD'] ?? '') : 'sesame';

const fake = createFakeSubsonic({ user: 'demo', password: 'sesame' });
let http: Server | undefined;
let url = realUrl ?? '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  if (realUrl) return;
  http = createServer((request, response) => {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    };
    if (request.method === 'OPTIONS') {
      response.writeHead(204, cors).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const target = new URL(request.url ?? '/', 'http://127.0.0.1');
      const body = Buffer.concat(chunks).toString('utf8');
      if (!target.pathname.startsWith('/rest/')) {
        response.writeHead(404, cors).end('Not found');
        return;
      }
      const answer = fake.handle(target, body || undefined);
      response
        .writeHead(answer.status, { ...cors, 'content-type': answer.contentType })
        .end(answer.body);
    });
  });
  await new Promise<void>((resolve) => http?.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()));
});

async function signIn(page: Page): Promise<void> {
  await page.goto('/sign-in?lang=en&theme=dark');
  await page.getByRole('textbox', { name: 'Server address' }).fill(url);
  await page.getByRole('textbox', { name: 'User name' }).fill(user);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText(`, ${user}`, {
    timeout: 15_000,
  });
}

test('Quick Connect on a Subsonic server says it is Jellyfin only', async ({ page }) => {
  await page.goto('/sign-in?lang=en&theme=dark');
  await page.getByRole('textbox', { name: 'Server address' }).fill(url);
  await page.getByRole('button', { name: 'Use Quick Connect instead' }).click();
  await expect(page.getByRole('alert')).toContainText('Quick Connect is a Jellyfin feature');
});

test('a wrong password is the wrong-password sentence', async ({ page }) => {
  await page.goto('/sign-in?lang=en&theme=dark');
  await page.getByRole('textbox', { name: 'Server address' }).fill(url);
  await page.getByRole('textbox', { name: 'User name' }).fill(user);
  await page.getByLabel('Password').fill(`${password}-wrong`);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toContainText('The user name or password is wrong.');
});

test('signs in, browses, plays, favourites and makes a playlist', async ({ page }) => {
  await signIn(page);

  // Browse: the library syncs from search3 and the songs list shows every song.
  await page.goto('/library?section=tracks&lang=en&theme=dark');
  await expect(page.getByText(/\d+ songs?/)).toBeVisible({ timeout: 15_000 });
  if (!realUrl) {
    await expect(page.getByText('4 songs')).toBeVisible();
    await page.getByRole('radio', { name: 'Albums' }).click();
    await expect(page.getByRole('link', { name: /Field Notes/ }).first()).toBeVisible();
    await page.getByRole('radio', { name: 'Songs' }).click();
  }

  // Play: the player bar shows the song and the position moves.
  const first = realUrl
    ? (
        (await page
          .getByRole('button', { name: /^Play / })
          .first()
          .getAttribute('aria-label')) ?? ''
      ).replace(/^Play /, '')
    : 'Algorithms';
  await page.getByRole('button', { name: `Play ${first}` }).click();
  const bar = page.getByRole('contentinfo');
  await expect(bar.getByRole('link', { name: 'Open now playing' })).toContainText(first);
  await expect(bar.getByRole('button', { name: 'Pause' })).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(async () => Number(await page.getByRole('slider', { name: 'Position' }).inputValue()), {
      timeout: 15_000,
    })
    .toBeGreaterThan(0.5);
  await bar.getByRole('button', { name: 'Pause' }).click();
  if (!realUrl) {
    expect(fake.state.scrobbles).toContainEqual({ id: 'tr-4', submission: false });
    const stream = fake.state.requests.find((r) => r.pathname === '/rest/stream.view');
    expect(stream?.searchParams.get('u')).toBe('demo');
    expect(stream?.searchParams.has('t')).toBe(true);
    expect(stream?.searchParams.has('p')).toBe(false);
  }

  // Favourite: the heart reaches the server.
  const row = page.getByRole('listitem').filter({ hasText: first });
  await row.getByRole('button', { name: 'Add to favourites' }).click();
  await expect(page.getByRole('status')).toContainText(`Added ${first} to favourites`);
  if (!realUrl) await expect.poll(() => fake.state.starred.has('tr-4')).toBe(true);

  // A playlist made from the song menu is on the server with the song in it.
  const name = `e2e ${Date.now()}`;
  await page.getByRole('button', { name: `More options for ${first}` }).click();
  await page.getByRole('menuitem', { name: 'Add to playlist' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'New playlist' }).click();
  await page.getByLabel('Playlist name').fill(name);
  await page.getByRole('button', { name: 'Create playlist' }).click();
  await expect(page.getByRole('status')).toContainText(`Created ${name}`);
  if (!realUrl) {
    await expect
      .poll(() => fake.state.playlists.find((p) => p.name === name)?.songs)
      .toEqual(['tr-4']);
  }
});
