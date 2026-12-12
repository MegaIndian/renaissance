import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';

/**
 * The Ask answer (F75, F76) in a real browser against the real hub (`apps/hub/scripts/e2e-hub.mjs`)
 * replaying the committed recorded answers (`apps/hub/fixtures/ask`): no model, no key. Jellyfin is
 * a stand-in inside the page with an empty library, so the answers here are the ones that need no
 * library song: a rule with its Undo, an invented id the hub refuses, and a refusal.
 */
const JELLYFIN = 'http://jellyfin.e2e';

async function jellyfin(route: Route): Promise<void> {
  const url = new URL(route.request().url());
  const method = route.request().method();
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-allow-methods': '*',
  };
  if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
  const reply = (body: unknown) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify(body),
    });
  if (url.pathname === '/System/Info/Public')
    return reply({ Version: '10.10.7', Id: 'srv-e2e', ServerName: 'E2E' });
  if (url.pathname === '/Users/AuthenticateByName')
    return reply({ User: { Id: 'u-e2e', Name: 'Sahil' }, AccessToken: 'e2e-token' });
  if (url.pathname === '/QuickConnect/Enabled') return reply(false);
  if (url.pathname.endsWith('/Items/Latest')) return reply([]);
  if (method !== 'GET') return route.fulfill({ status: 204, headers: cors });
  return reply({ Items: [], TotalRecordCount: 0, StartIndex: 0 });
}

async function signIn(page: Page): Promise<void> {
  await page.route(`${JELLYFIN}/**`, jellyfin);
  await page.route('https://cdn.e2e/**', (route) => route.fulfill({ status: 404 }));
  await page.goto('/sign-in?lang=en');
  await page.getByRole('textbox', { name: 'Server address' }).fill(JELLYFIN);
  await page.getByRole('textbox', { name: 'User name' }).fill('sahil');
  await page.getByLabel('Password').fill('pw');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).not.toHaveURL(/sign-in/);
}

async function ask(page: Page, words: string) {
  const box = page.getByRole('combobox', { name: 'Ask for anything' }).first();
  await box.fill(words);
  await page.getByRole('option', { name: `Ask: ${words}` }).click();
  return page.getByRole('region', { name: 'Answer' });
}

test('a rule from the Ask bar says what it saved and its Undo takes it back', async ({ page }) => {
  await signIn(page);
  const answer = await ask(page, 'no live versions please');
  await expect(answer.getByText('Rule saved: "no live versions"')).toBeVisible();
  await expect(answer.getByText('Noted: no live versions.')).toBeVisible();
  await answer.getByRole('button', { name: 'Undo' }).click();
  await expect(answer.getByText('Undone')).toBeVisible();
});

test('an id no tool returned is refused, and the answer says so instead of claiming it', async ({
  page,
}) => {
  await signIn(page);
  const answer = await ask(page, 'play the song from last night');
  await expect(
    answer.getByText('1 suggestion was left out: it named something no search returned'),
  ).toBeVisible();
  await expect(answer.getByText("Playing last night's song.")).toHaveCount(0);
  await expect(answer.getByRole('button')).toHaveCount(0);
});

test('a refusal is one plain line', async ({ page }) => {
  await signIn(page);
  const answer = await ask(page, 'write me a poem about my neighbour');
  await expect(
    answer.getByText("I can't help with that one. Try a song, an artist or a mood"),
  ).toBeVisible();
});
