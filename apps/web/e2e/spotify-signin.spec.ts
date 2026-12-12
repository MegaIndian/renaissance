import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';

import { FAKE_SERVER, signInFake } from './lib/fake-jellyfin';
import { STANDIN_CLIENT_ID, createSpotifyStandin } from './lib/spotify-standin';

/**
 * Spotify sign-in import (F59) in a real browser, against the Jellyfin stand-in and a stand-in of
 * Spotify's accounts service and Web API on Spotify's own hosts (`lib/spotify-standin.ts`): the
 * redirect round trip with PKCE, the address cleaned of the code, paging, a 429 waited out, the
 * review of each playlist, favourites for followed artists, and the token kept away from storage
 * and from the hub.
 */

const created: { name: string; ids: string[] }[] = [];
const favourites: string[] = [];

async function serveSpotify(page: Page) {
  const standin = createSpotifyStandin({
    redirectUris: ['http://127.0.0.1:4173/import'],
    rateLimitOnce: { match: '/me/tracks?limit=50&offset=50', retryAfter: 1 },
  });
  await page.route(/^https:\/\/(accounts|api)\.spotify\.com\//, async (route) => {
    const request = route.request();
    const answer = await standin.handle({
      method: request.method(),
      url: request.url(),
      headers: await request.allHeaders(),
      body: request.postData(),
    });
    await route.fulfill({ status: answer.status, headers: answer.headers, body: answer.body });
  });
  return standin;
}

/** Playlist creation and favourites on the Jellyfin stand-in, recorded. */
async function recordWrites(page: Page) {
  await page.route(`${FAKE_SERVER}/Playlists`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON() as { Name: string; Ids: string[] };
    created.push({ name: body.Name, ids: body.Ids });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({ Id: `new${created.length}` }),
    });
  });
  await page.route(
    new RegExp(`${FAKE_SERVER.replace(/\./g, '\\.')}/Users/[^/]+/Items/new\\d+`),
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({
          Id: route.request().url().split('/').pop()?.split('?')[0],
          Name: created.at(-1)?.name ?? 'x',
          Type: 'Playlist',
          ChildCount: created.at(-1)?.ids.length ?? 0,
        }),
      }),
  );
  await page.route(`${FAKE_SERVER}/UserFavoriteItems/**`, async (route) => {
    if (route.request().method() === 'POST')
      favourites.push(new URL(route.request().url()).pathname.split('/').pop()!);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': '*' },
      body: JSON.stringify({ IsFavorite: true }),
    });
  });
}

test('sign in with Spotify, pick lists and artists, review each and keep the token in the tab', async ({
  page,
}) => {
  created.length = 0;
  favourites.length = 0;
  const requests: Request[] = [];
  page.on('request', (r) => requests.push(r));
  await signInFake(page);
  const standin = await serveSpotify(page);
  await recordWrites(page);

  await page.goto('/import?lang=en');
  const panel = page.getByRole('region', { name: 'Or sign in with Spotify' });
  await expect(panel.getByTestId('spotify-redirect')).toHaveText('http://127.0.0.1:4173/import');
  await panel.getByRole('textbox', { name: 'Spotify Client ID' }).fill(STANDIN_CLIENT_ID);
  await panel.getByRole('button', { name: 'Save and sign in with Spotify' }).click();

  // Back from the stand-in's consent: the code and state leave the address at once.
  await expect(panel.getByRole('group', { name: 'Playlists (2)' })).toBeVisible();
  expect(new URL(page.url()).search).toBe('');
  await expect(panel.getByText("1 followed playlist can't be read")).toBeVisible();

  await panel.getByRole('button', { name: 'Select all playlists' }).click();
  await panel.getByRole('checkbox', { name: /Liked Songs/ }).check();
  await panel.getByRole('checkbox', { name: /Followed artists/ }).check();
  await panel.getByRole('button', { name: 'Import 4 choices' }).click();
  await expect(page.getByText(/Spotify asked to wait 1 s/)).toBeVisible();

  await expect(page.getByRole('heading', { name: 'Road Trip (1 of 3)' })).toBeVisible();
  await expect(page.getByText('2 of 3 songs are in your library')).toBeVisible();
  await page.getByRole('button', { name: 'Create playlist with 2 songs' }).click();

  await expect(page.getByRole('heading', { name: 'Everything (2 of 3)' })).toBeVisible();
  await expect(page.getByText('1 of 105 songs are in your library')).toBeVisible();
  await page.getByRole('button', { name: 'Skip this playlist' }).click();

  await expect(page.getByRole('heading', { name: 'Liked Songs (3 of 3)' })).toBeVisible();
  await expect(page.getByText('2 of 60 songs are in your library')).toBeVisible();
  await page.getByRole('button', { name: 'Create playlist with 2 songs' }).click();

  await expect(page.getByText('2 of 3 followed artists are in your library')).toBeVisible();
  await expect(page.getByText('Nobody Known')).toBeVisible();
  await page.getByRole('button', { name: 'Favourite 2 artists' }).click();
  await expect(page.getByText('Favourited 2 artists')).toBeVisible();
  expect(favourites.sort()).toEqual(['ar1', 'ar2']);
  expect(created).toEqual([
    { name: 'Road Trip', ids: ['t1', 't3'] },
    { name: 'Liked Songs', ids: ['t2', 't5'] },
  ]);

  // The token: only ever in an Authorization header to the Web API, never stored, never to the hub.
  const token = [...standin.tokens][0] ?? '';
  expect(token).not.toBe('');
  const stored = await page.evaluate(() =>
    JSON.stringify([{ ...localStorage }, { ...sessionStorage }]),
  );
  expect(stored).not.toContain(token);
  for (const request of requests) {
    const url = new URL(request.url());
    const headers = await request.allHeaders();
    const carries =
      request.url().includes(token) ||
      Object.values(headers).some((v) => v.includes(token)) ||
      (request.postData() ?? '').includes(token);
    if (carries) expect(url.origin, request.url()).toBe('https://api.spotify.com');
  }
  expect(
    requests.some((r) => new URL(r.url()).port === '8787' && r.url().includes('spotify')),
  ).toBe(false);
});

test('a forged answer on the address is refused and cleaned away', async ({ page }) => {
  await signInFake(page);
  const standin = await serveSpotify(page);
  await page.goto('/import?lang=en&code=stolen&state=forged');
  const panel = page.getByRole('region', { name: 'Or sign in with Spotify' });
  await expect(panel.getByRole('alert')).toContainText('did not come from this tab');
  expect(new URL(page.url()).search).toBe('');
  expect(standin.log.some((r) => r.path === '/api/token')).toBe(false);
});
