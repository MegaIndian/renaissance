import type { CareAnswer, CareLogEntry, CareRecord } from '@renaissance/core/care';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setLanguage } from '../lib/i18n';
import { toastStore } from '../lib/toast';
import { signInFake } from '../test/fakes';
import { renderApp } from '../test/render';
import { changeRows } from './Care';

const at = '2026-12-12T09:00:00.000Z';

function record(over: Partial<CareRecord> & Pick<CareRecord, 'id' | 'kind'>): CareRecord {
  return {
    title: 'Lemonade',
    artist: 'Beyoncé',
    items: [],
    fix: null,
    status: 'open',
    foundAt: at,
    updatedAt: at,
    ...over,
  };
}

const split = record({
  id: 'split-album-0000aaaa',
  kind: 'split-album',
  items: [
    { id: 'al-1', title: 'Lemonade' },
    { id: 'al-2', title: 'Lemonade' },
  ],
  differs: ['albumArtist'],
  source: 'library',
  fix: {
    kind: 'tags',
    changes: [
      { itemId: 's4', field: 'albumArtist', from: 'Beyonce feat. Jack White', to: 'Beyoncé' },
      { itemId: 's5', field: 'albumArtist', from: 'Beyonce feat. Jack White', to: 'Beyoncé' },
    ],
  },
});
const dup = record({
  id: 'duplicate-song-0000bbbb',
  kind: 'duplicate-song',
  title: 'Halo',
  items: [
    { id: 'keep', title: 'Halo', quality: 'FLAC · 1,000 kbps', path: '/music/Halo.flac' },
    { id: 'extra', title: 'Halo', quality: 'MP3 · 192 kbps', path: '/music/Downloads/Halo.mp3' },
  ],
  source: 'library',
  fix: { kind: 'hide', keep: 'keep', hide: ['extra'] },
});
const cover = record({
  id: 'missing-cover-0000cccc',
  kind: 'missing-cover',
  title: '21',
  artist: 'Adele',
  items: [{ id: 'al-21', title: '21' }],
  source: 'deezer',
  fix: { kind: 'cover', albumId: 'al-21', imageUrl: 'https://cdn.deezer.test/21.jpg' },
});
const year = record({
  id: 'missing-year-0000dddd',
  kind: 'missing-year',
  title: '19',
  artist: 'Adele',
  items: [{ id: 'y1', title: 'One' }],
  need: 'year',
});
const ignored = record({
  id: 'unknown-artist-0000eeee',
  kind: 'unknown-artist',
  title: 'Hello',
  status: 'ignored',
  items: [{ id: 'u', title: 'Hello' }],
});

/** The hub's /care routes in memory: what the screen sends and what it gets back. */
function fakeHub(options: { status?: number; running?: boolean; failApply?: string } = {}) {
  const findings = new Map([split, dup, cover, year, ignored].map((f) => [f.id, { ...f }]));
  const scan: CareAnswer['scan'] = options.running
    ? { running: true, phase: 'looking-up', done: 3, total: 10, startedAt: at, songs: 12 }
    : { running: false, done: 0, total: 0, startedAt: at, finishedAt: at, songs: 12 };
  const log: CareLogEntry[] = [{ id: 1, at, who: 'Sahil', action: 'scan', count: 4 }];
  const calls: string[] = [];
  const json = (body: unknown, status = 200) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  const fetchMock = vi.fn((input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = init.method ?? 'GET';
    calls.push(`${method} ${url.pathname}`);
    if (!url.pathname.startsWith('/care')) return json({ error: 'not here' }, 404);
    if (options.status) return json({ error: 'forbidden' }, options.status);
    if (url.pathname === '/care') return json({ scan, findings: [...findings.values()] });
    if (url.pathname === '/care/summary') {
      const open = [...findings.values()].filter((f) => f.status === 'open').length;
      return json({ open, scan });
    }
    if (url.pathname === '/care/log') return json(log);
    if (url.pathname === '/care/scan') return json({ scan: { ...scan, running: true } }, 202);
    const m = /^\/care\/findings\/([^/]+)\/(apply|undo|ignore|restore)$/.exec(url.pathname);
    if (m) {
      const f = findings.get(decodeURIComponent(m[1]!));
      if (!f) return json({ error: 'not_found' }, 404);
      if (options.failApply === f.id) return json({ error: 'stale' }, 409);
      const status = { apply: 'applied', undo: 'open', ignore: 'ignored', restore: 'open' }[
        m[2] as 'apply'
      ] as CareRecord['status'];
      Object.assign(f, { status, ...(status === 'applied' ? { appliedBy: 'Sahil' } : {}) });
      log.unshift({
        id: log.length + 1,
        at,
        who: 'Sahil',
        action: m[2] as 'apply',
        title: f.title,
      });
      return json(f);
    }
    return json({ error: 'no route' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, findings };
}

afterEach(() => {
  vi.unstubAllGlobals();
  toastStore.set(null);
  setLanguage('en');
});

describe('Library care screen', () => {
  it('groups the open findings with their proposals and previews', async () => {
    setLanguage('en');
    signInFake();
    fakeHub();
    renderApp('/care');
    expect(await screen.findByRole('heading', { name: 'Library care' })).toBeInTheDocument();
    expect(await screen.findByText('4 findings')).toBeInTheDocument();
    for (const group of ['Duplicate songs', 'Albums split apart', 'Tags', 'Covers'])
      expect(screen.getByRole('heading', { name: group })).toBeInTheDocument();

    const lemonade = screen.getByRole('listitem', { name: 'Lemonade · Beyoncé' });
    expect(within(lemonade).getByText('Listed as 2 albums: different album artist')).toBeVisible();
    expect(
      within(lemonade).getByText('album artist: Beyonce feat. Jack White → Beyoncé', {
        exact: false,
      }),
    ).toBeVisible();
    expect(within(lemonade).getByText('on 2 songs')).toBeVisible();
    expect(within(lemonade).getByText('From the rest of the album')).toBeVisible();

    const halo = screen.getByRole('listitem', { name: 'Halo · Beyoncé' });
    expect(within(halo).getByText('On the server 2 times')).toBeVisible();
    expect(within(halo).getByText('/music/Downloads/Halo.mp3')).toBeVisible();
    expect(within(halo).getByRole('button', { name: 'Hide the extra copy' })).toBeEnabled();
    expect(within(halo).getByRole('button', { name: 'Copy paths' })).toBeEnabled();

    const adele = screen.getByRole('listitem', { name: '21 · Adele' });
    expect(within(adele).getByRole('img', { name: 'Cover from Deezer for 21' })).toHaveAttribute(
      'src',
      'https://cdn.deezer.test/21.jpg',
    );
    const nineteen = screen.getByRole('listitem', { name: '19 · Adele' });
    expect(within(nineteen).queryByRole('button', { name: 'Apply' })).toBeNull();
    expect(within(nineteen).getByText(/No fix found yet/)).toBeVisible();
    expect(screen.getByText(/^Checked .* · 12 songs$/)).toBeVisible();
    expect(document.title).toBe('Library care · Renaissance');
  });

  it('applies a fix, says so with an undo, and the undo puts it back', async () => {
    setLanguage('en');
    signInFake();
    const { calls, findings } = fakeHub();
    renderApp('/care');
    const user = userEvent.setup();
    const row = await screen.findByRole('listitem', { name: 'Lemonade · Beyoncé' });
    await user.click(within(row).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(toastStore.get()?.message).toBe('Fixed: Lemonade'));
    expect(calls).toContain('POST /care/findings/split-album-0000aaaa/apply');
    expect(screen.queryByRole('listitem', { name: 'Lemonade · Beyoncé' })).toBeNull();

    toastStore.get()?.undo?.();
    await waitFor(() => expect(findings.get(split.id)?.status).toBe('open'));
    expect(calls).toContain('POST /care/findings/split-album-0000aaaa/undo');
    expect(await screen.findByRole('listitem', { name: 'Lemonade · Beyoncé' })).toBeVisible();
  });

  it('shows fixed findings with Undo and ignored ones with Show again', async () => {
    setLanguage('en');
    signInFake();
    const { calls } = fakeHub();
    renderApp('/care');
    const user = userEvent.setup();
    const halo = await screen.findByRole('listitem', { name: 'Halo · Beyoncé' });
    await user.click(within(halo).getByRole('button', { name: 'Hide the extra copy' }));
    await waitFor(() => expect(toastStore.get()?.message).toBe('Fixed: Halo'));
    await user.click(screen.getByRole('radio', { name: 'Fixed' }));
    const fixed = await screen.findByRole('listitem', { name: 'Halo · Beyoncé' });
    expect(within(fixed).getByText('Fixed by Sahil')).toBeVisible();
    await user.click(within(fixed).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(toastStore.get()?.message).toBe('Put back: Halo'));

    await user.click(screen.getByRole('radio', { name: 'Ignored' }));
    const hello = await screen.findByRole('listitem', { name: 'Hello · Beyoncé' });
    await user.click(within(hello).getByRole('button', { name: 'Show again' }));
    await waitFor(() => expect(toastStore.get()?.message).toBe('Back on the list: Hello'));
    expect(calls).toContain('POST /care/findings/unknown-artist-0000eeee/restore');
  });

  it('ignores a finding, with an undo that shows it again', async () => {
    setLanguage('en');
    signInFake();
    const { findings } = fakeHub();
    renderApp('/care');
    const user = userEvent.setup();
    const row = await screen.findByRole('listitem', { name: '21 · Adele' });
    await user.click(within(row).getByRole('button', { name: 'Ignore' }));
    await waitFor(() => expect(toastStore.get()?.message).toBe('Ignored: 21'));
    toastStore.get()?.undo?.();
    await waitFor(() => expect(findings.get(cover.id)?.status).toBe('open'));
  });

  it('says why a fix was refused', async () => {
    setLanguage('en');
    signInFake();
    fakeHub({ failApply: split.id });
    renderApp('/care');
    const user = userEvent.setup();
    const row = await screen.findByRole('listitem', { name: 'Lemonade · Beyoncé' });
    await user.click(within(row).getByRole('button', { name: 'Apply' }));
    await waitFor(() =>
      expect(toastStore.get()).toMatchObject({
        message: 'The server changed since the check. Check again first.',
        tone: 'danger',
      }),
    );
  });

  it('starts a check and shows its progress', async () => {
    setLanguage('en');
    signInFake();
    const { calls } = fakeHub({ running: true });
    renderApp('/care');
    expect(await screen.findByText('Looking up fixes, 3 of 10…')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Check now' })).toBeDisabled();
    expect(screen.getByRole('progressbar')).toHaveAttribute('value', '3');
    expect(calls.filter((c) => c === 'GET /care').length).toBeGreaterThanOrEqual(1);
  });

  it('a check on demand asks the hub', async () => {
    setLanguage('en');
    signInFake();
    const { calls } = fakeHub();
    renderApp('/care');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Check now' }));
    await waitFor(() => expect(calls).toContain('POST /care/scan'));
    expect(await screen.findByText('Reading the library…')).toBeVisible();
  });

  it('shows the log on a tap', async () => {
    setLanguage('en');
    signInFake();
    fakeHub();
    renderApp('/care');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Show the log' }));
    expect(await screen.findByText('Checked the library: 4 to look at')).toBeVisible();
  });

  it('tells a member it is for admins', async () => {
    setLanguage('en');
    signInFake();
    fakeHub({ status: 403 });
    renderApp('/care');
    expect(await screen.findByText('Only an admin can see library care.')).toBeVisible();
  });

  it('reads in Gujarati', async () => {
    setLanguage('gu');
    signInFake();
    fakeHub();
    renderApp('/care');
    expect(await screen.findByRole('heading', { name: 'લાઇબ્રેરીની સંભાળ' })).toBeVisible();
    expect(await screen.findByText('4 મુદ્દા')).toBeVisible();
  });
});

describe('Settings entry', () => {
  it('shows Library care to an admin with the count', async () => {
    setLanguage('en');
    signInFake();
    fakeHub();
    renderApp('/settings');
    const link = await screen.findByRole('link', { name: 'Open library care' });
    expect(link).toHaveAttribute('href', '/care');
    expect(screen.getByText('4 things to look at')).toBeVisible();
  });

  it('shows nothing to a member', async () => {
    setLanguage('en');
    signInFake();
    const { calls } = fakeHub({ status: 403 });
    renderApp('/settings');
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeVisible();
    await waitFor(() => expect(calls).toContain('GET /care/summary'));
    expect(screen.queryByRole('link', { name: 'Open library care' })).toBeNull();
  });
});

describe('changeRows', () => {
  it('folds the same change on several songs into one row, track numbers into a list', () => {
    expect(
      changeRows([
        { itemId: 'a', field: 'year', from: null, to: 2011 },
        { itemId: 'b', field: 'year', from: null, to: 2011 },
        { itemId: 'a', field: 'track', from: null, to: 1 },
        { itemId: 'b', field: 'track', from: null, to: 2 },
      ]),
    ).toEqual([
      { field: 'year', from: null, to: 2011, count: 2 },
      { field: 'track', from: null, to: '1, 2', count: 2 },
    ]);
  });
});
