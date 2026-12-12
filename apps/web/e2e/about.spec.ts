import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';

/**
 * "About this album" (F81) in a real browser: a Jellyfin stand-in in the page with one album, and
 * the hub's `/about` answered in the page from a recorded answer (the hub's own path, MusicBrainz
 * and Wikipedia included, is covered by `apps/hub/test/about.test.ts` against recorded responses;
 * nothing here reaches the network). `SHOTS_DIR` also saves the screenshots for the PR.
 */
const JELLYFIN = 'http://jellyfin.e2e';
const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': '*',
};

const album = {
  Id: 'kob',
  Name: 'Kind of Blue',
  Type: 'MusicAlbum',
  ProductionYear: 1959,
  Genres: ['Jazz'],
  AlbumArtist: 'Miles Davis',
  AlbumArtists: [{ Id: 'md', Name: 'Miles Davis' }],
  ChildCount: 5,
  RunTimeTicks: 27_500_000_000,
};
const titles = ['So What', 'Freddie Freeloader', 'Blue in Green', 'All Blues', 'Flamenco Sketches'];
const tracks = titles.map((title, i) => ({
  Id: `kob-${i + 1}`,
  Name: title,
  Type: 'Audio',
  IndexNumber: i + 1,
  ParentIndexNumber: 1,
  RunTimeTicks: 5_400_000_000,
  AlbumId: 'kob',
  Album: 'Kind of Blue',
  AlbumArtist: 'Miles Davis',
  Artists: ['Miles Davis'],
  ArtistItems: [{ Id: 'md', Name: 'Miles Davis' }],
}));

async function jellyfin(route: Route): Promise<void> {
  const url = new URL(route.request().url());
  const method = route.request().method();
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
  if (url.pathname === '/Users/u-e2e/Items/kob') return reply(album);
  if (method !== 'GET') return route.fulfill({ status: 204, headers: cors });
  const types =
    url.searchParams.get('IncludeItemTypes') ?? url.searchParams.get('includeItemTypes');
  const page = (items: unknown[]) => reply({ Items: items, TotalRecordCount: items.length });
  if (url.pathname === '/Items' && types === 'MusicAlbum') return page([album]);
  if (url.pathname === '/Items' && types === 'Audio') return page(tracks);
  return page([]);
}

const summarised = {
  kind: 'album',
  id: 'kob',
  facts: {
    title: 'Kind of Blue',
    artist: 'Miles Davis',
    year: 1959,
    type: 'Album',
    labels: ['Columbia'],
    genres: ['jazz', 'cool jazz', 'modal jazz', 'hard bop', 'post-bop'],
    tracks: 5,
    format: '12" Vinyl',
    editions: 128,
    description: '1959 studio album by Miles Davis',
  },
  excerpt: {
    text: 'Kind of Blue is a studio album by the American jazz musician Miles Davis, released on August 17, 1959, through Columbia Records.',
    language: 'en',
    source: 'wikipedia',
  },
  summary: {
    sentences: [
      { text: 'Kind of Blue is an album by Miles Davis.', sources: ['musicbrainz'] },
      { text: 'MusicBrainz dates its first release to 1959.', sources: ['musicbrainz'] },
      {
        text: 'Kind of Blue is a studio album by the American jazz musician Miles Davis, released on August 17, 1959, through Columbia Records.',
        sources: ['wikipedia'],
      },
      {
        text: 'Its genres there are jazz, cool jazz, modal jazz, hard bop, post-bop.',
        sources: ['musicbrainz'],
      },
    ],
    language: 'en',
    model: 'recorded',
    hash: '0123456789abcdef',
  },
  sources: [
    {
      id: 'musicbrainz',
      title: 'Kind of Blue',
      url: 'https://musicbrainz.org/release-group/8e8a594f-2175-38c7-a871-abb68ec363e7',
    },
    {
      id: 'wikipedia',
      title: 'Kind of Blue',
      url: 'https://en.wikipedia.org/wiki/Kind_of_Blue',
      language: 'en',
    },
    { id: 'wikidata', title: 'Kind of Blue', url: 'https://www.wikidata.org/wiki/Q283221' },
  ],
  fetchedAt: '2026-12-12T00:00:00.000Z',
};
const { summary: _summary, ...withoutSummary } = summarised;
const reported = { ...withoutSummary, reason: 'reported' };

async function stubAbout(page: Page): Promise<string[]> {
  const asked: string[] = [];
  await page.route(
    (url) => url.port === '8787' && url.pathname.startsWith('/about/'),
    (route) => {
      const method = route.request().method();
      if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      asked.push(`${method} ${new URL(route.request().url()).pathname}`);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: cors,
        body: JSON.stringify(method === 'POST' ? reported : summarised),
      });
    },
  );
  return asked;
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

test('About this album shows the facts and a summary with its sources; a report hides it', async ({
  page,
}) => {
  const asked = await stubAbout(page);
  await signIn(page);
  await page.goto('/album/kob?lang=en');
  await expect(page.getByRole('heading', { name: 'Kind of Blue' })).toBeVisible();
  // Nothing is asked until the section is opened.
  expect(asked).toEqual([]);
  await page.getByRole('button', { name: 'About this album' }).click();
  const note = page.getByRole('region', { name: 'About Kind of Blue' });
  await expect(note.getByText('Columbia', { exact: true })).toBeVisible();
  await expect(note.getByText('5 tracks · 12" Vinyl · 128 editions listed')).toBeVisible();
  await expect(note.getByText('Summary', { exact: true })).toBeVisible();
  await expect(note.getByRole('link', { name: /^Source: / })).toHaveCount(4);
  await expect(note.getByRole('link', { name: /^Wikipedia: Kind of Blue/ })).toHaveAttribute(
    'href',
    'https://en.wikipedia.org/wiki/Kind_of_Blue',
  );
  expect(asked).toEqual(['GET /about/album/kob']);

  const shots = process.env['SHOTS_DIR'];
  if (shots) {
    for (const [name, width, height] of [
      ['phone', 390, 1400],
      ['tablet', 820, 1200],
      ['desktop', 1280, 1100],
    ] as const) {
      for (const scheme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.setViewportSize({ width, height });
        await note.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${shots}/about-album-${name}-en-${scheme}.png` });
      }
    }
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 1280, height: 720 });
  }

  await note.getByRole('button', { name: 'Report a mistake' }).click();
  await expect(
    note.getByText("Thanks. That summary is hidden and won't be shown again"),
  ).toBeVisible();
  await expect(note.getByText('Summary', { exact: true })).toHaveCount(0);
  await expect(note.getByText('From Wikipedia (English)')).toBeVisible();
  expect(asked.at(-1)).toBe('POST /about/album/kob/report/0123456789abcdef');
  if (shots) await page.screenshot({ path: `${shots}/about-album-reported-desktop-en-dark.png` });
});
