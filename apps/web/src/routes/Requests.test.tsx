import type { HubClient, HubEvent, MusicRequest, Profile } from '@renaissance/core';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { houseStore, resetHouseForTests } from '../lib/house-requests';
import { requestsStore, setHubForTests } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { updateSettings } from '../lib/settings';
import { toastStore } from '../lib/toast';
import { request } from '../test/hub';
import { renderWithI18n } from '../test/render';
import { Requests } from './Requests';

const profile = (role: Profile['role']): Profile => ({
  id: 'u1',
  name: 'Sahil',
  role,
  mode: 'advanced',
  language: 'en',
});

function put(...list: MusicRequest[]): void {
  requestsStore.set(new Map(list.map((r) => [r.id, r])));
}

/** A client whose `me` answers with this role; the rest are spies the test can read. */
function client(role: Profile['role'], over: Partial<Record<keyof HubClient, unknown>> = {}) {
  let houseEmit: ((event: HubEvent) => void) | null = null;
  const c = {
    me: vi.fn().mockResolvedValue(profile(role)),
    requests: vi.fn().mockResolvedValue([]),
    events: vi.fn((onEvent: (e: HubEvent) => void, _onError: unknown, scope?: string) => {
      if (scope === 'house') houseEmit = onEvent;
      return () => {};
    }),
    retryRequest: vi.fn(),
    cancelRequest: vi.fn(),
    ...over,
  };
  return {
    client: c as unknown as HubClient,
    spies: c,
    emitHouse: (e: HubEvent) => houseEmit?.(e),
  };
}

beforeEach(() => {
  setLanguage('en');
  resetHouseForTests();
});

afterEach(() => {
  localStorage.clear();
  setHubForTests(null);
  resetHouseForTests();
  updateSettings({ mode: 'simple' });
});

describe('Requests tab', () => {
  it('says so when nothing has been requested', () => {
    setHubForTests(null);
    renderWithI18n(<Requests />);
    expect(screen.getByText('Nothing requested yet')).toBeInTheDocument();
  });

  it('gives every state its pill, progress in words and failures in plain words', () => {
    updateSettings({ mode: 'advanced' });
    setHubForTests(client('member').client);
    put(
      request({ id: '11111111-1111-4111-8111-111111111101', title: 'A', status: 'requested' }),
      request({ id: '11111111-1111-4111-8111-111111111102', title: 'B', status: 'finding' }),
      request({
        id: '11111111-1111-4111-8111-111111111103',
        title: 'C',
        status: 'downloading',
        progress: { unit: 'percent', done: 42, total: 100, etaSeconds: 70 },
      }),
      request({ id: '11111111-1111-4111-8111-111111111104', title: 'D', status: 'importing' }),
      request({ id: '11111111-1111-4111-8111-111111111105', title: 'E', status: 'ready' }),
      request({
        id: '11111111-1111-4111-8111-111111111106',
        title: 'F',
        status: 'failed',
        reason: 'no_results',
      }),
      request({
        id: '11111111-1111-4111-8111-111111111107',
        title: 'G',
        status: 'failed',
        reason: 'download_failed',
      }),
      request({
        id: '11111111-1111-4111-8111-111111111108',
        title: 'H',
        status: 'failed',
        reason: 'import_failed',
      }),
      request({ id: '11111111-1111-4111-8111-111111111109', title: 'I', status: 'cancelled' }),
    );
    const { container } = renderWithI18n(<Requests />);
    const pills = [...container.querySelectorAll('[data-status]')].map((p) => p.textContent);
    expect(pills.sort()).toEqual(
      [
        'Requested',
        'Finding',
        'Downloading',
        'Adding',
        'Ready',
        'Failed',
        'Failed',
        'Failed',
        'Cancelled',
      ].sort(),
    );
    const bar = screen.getByRole('progressbar', { name: 'Downloading: C' });
    expect(bar).toHaveAttribute('aria-valuetext', '42% downloaded · about a minute left');
    expect(screen.getByText('Nobody is sharing this song right now')).toBeInTheDocument();
    expect(screen.getByText('The download stopped')).toBeInTheDocument();
    expect(screen.getByText('Found it but could not add it to the library')).toBeInTheDocument();
    // Try again on the three failed rows and the cancelled one; Cancel only before the download.
    expect(screen.getAllByRole('button', { name: /^Try again: / })).toHaveLength(4);
    expect(screen.getByRole('button', { name: 'Try again: I' })).toBeInTheDocument();
    expect(
      screen.getAllByRole('button', { name: /^Cancel: / }).map((b) => b.textContent),
    ).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Cancel: A' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel: B' })).toBeInTheDocument();
  });

  it("opens the hub's lines for a request in advanced mode only, collapsed", async () => {
    const failed = request({
      title: 'Halo',
      artist: 'Beyoncé',
      status: 'failed',
      reason: 'download_failed',
      steps: [
        { at: '2026-12-10T10:00:00.000Z', status: 'requested' },
        {
          at: '2026-12-10T10:04:00.000Z',
          status: 'failed',
          reason: 'download_failed',
          detail: 'Halo.flac from cuchillo: Completed, Errored (Transfer rejected)',
        },
      ],
    });
    updateSettings({ mode: 'advanced' });
    setHubForTests(client('member').client);
    put(failed);
    const { unmount, container } = renderWithI18n(<Requests />);
    const details = container.querySelector('details')!;
    expect(details).not.toHaveAttribute('open');
    expect(within(details).getByText('What happened')).toBeInTheDocument();
    expect(within(details).getByText('Code: download_failed')).toBeInTheDocument();
    expect(within(details).getByText(/Transfer rejected/)).toBeInTheDocument();
    await userEvent.setup().click(within(details).getByText('What happened'));
    expect(details).toHaveAttribute('open');
    unmount();

    updateSettings({ mode: 'simple' });
    renderWithI18n(<Requests />);
    expect(screen.getByText('The download stopped')).toBeInTheDocument();
    expect(screen.queryByText('What happened')).toBeNull();
    expect(screen.queryByText(/Transfer rejected/)).toBeNull();
  });

  it('lists newest first, one row per song, without Discover songs, and retries a failed one', async () => {
    const retried = request({
      id: '33333333-3333-4333-8333-333333333333',
      title: 'Halo',
      artist: 'Beyoncé',
      status: 'requested',
    });
    const { client: c, spies } = client('member', {
      retryRequest: vi.fn().mockResolvedValue(retried),
    });
    setHubForTests(c);
    put(
      request({ title: 'Fireman', status: 'downloading', createdAt: '2026-12-05T10:00:00.000Z' }),
      request({
        id: '22222222-2222-4222-8222-222222222222',
        title: 'Starboy',
        artist: 'The Weeknd',
        status: 'ready',
        createdAt: '2026-12-05T11:00:00.000Z',
      }),
      request({
        id: '33333333-3333-4333-8333-333333333333',
        title: 'Halo',
        artist: 'Beyoncé',
        status: 'failed',
        reason: 'no_results',
        createdAt: '2026-12-05T09:00:00.000Z',
      }),
      // Fetched by Discover in the background: not something anyone asked for.
      request({
        id: '77777777-7777-4777-8777-777777777777',
        title: 'RAPSTAR',
        artist: 'Polo G',
        status: 'ready',
        origin: 'discover',
      }),
      // An older failed ask for the same song: the newer request stands for it.
      request({
        id: '55555555-5555-4555-8555-555555555555',
        title: 'Starboy',
        artist: 'The Weeknd',
        status: 'failed',
        createdAt: '2026-12-05T08:00:00.000Z',
      }),
    );
    renderWithI18n(<Requests />);
    expect(screen.getByText('3 requests')).toBeInTheDocument();
    const rows = within(screen.getByRole('list')).getAllByRole('listitem');
    expect(rows.map((li) => li.textContent)).toEqual([
      expect.stringContaining('Starboy'),
      expect.stringContaining('Fireman'),
      expect.stringContaining('Halo'),
    ]);
    expect(screen.queryByText('RAPSTAR')).toBeNull();
    // Simple mode: no switch, no step log, big art.
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.queryByText('What happened')).toBeNull();

    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again: Halo' }));
    expect(spies.retryRequest).toHaveBeenCalledWith('33333333-3333-4333-8333-333333333333');
    const halo = within(screen.getByRole('list'))
      .getAllByRole('listitem')
      .find((li) => li.textContent?.includes('Halo'))!;
    expect(await within(halo).findByText('Requested')).toBeInTheDocument();
    expect(within(halo).queryByRole('button', { name: /Try again/ })).toBeNull();
  });

  it('offers no Try again or Cancel on a request someone else made, and says who asked', () => {
    setHubForTests(client('member').client);
    put(
      request({
        title: 'Tum Hi Ho',
        status: 'failed',
        requestedBy: 'u-mom',
        requestedByName: 'Mom',
        watchers: ['u1'],
      }),
    );
    renderWithI18n(<Requests />);
    expect(screen.getByText(/asked by Mom/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Try again/ })).toBeNull();
  });

  it('shows the scope switch to an admin in advanced mode only, never to a member', async () => {
    updateSettings({ mode: 'advanced' });
    const member = client('member');
    setHubForTests(member.client);
    const view = renderWithI18n(<Requests />);
    await act(async () => {});
    expect(member.spies.me).toHaveBeenCalled();
    expect(screen.queryByRole('radiogroup', { name: 'Whose requests' })).toBeNull();
    view.unmount();

    resetHouseForTests();
    setHubForTests(client('admin').client);
    const adminView = renderWithI18n(<Requests />);
    expect(await screen.findByRole('radiogroup', { name: 'Whose requests' })).toBeInTheDocument();
    adminView.unmount();

    updateSettings({ mode: 'simple' });
    renderWithI18n(<Requests />);
    await act(async () => {});
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it("lists the whole house for an admin, live, with each asker's name, and retries there", async () => {
    updateSettings({ mode: 'advanced' });
    const moms = request({
      id: '88888888-8888-4888-8888-888888888888',
      title: 'Tum Hi Ho',
      artist: 'Arijit Singh',
      requestedBy: 'u-mom',
      requestedByName: 'Mom',
      status: 'failed',
      reason: 'no_candidates',
    });
    const admin = client('admin', {
      requests: vi.fn(async (scope?: string) => (scope === 'house' ? [moms] : [])),
      retryRequest: vi.fn().mockResolvedValue({ ...moms, status: 'requested', reason: undefined }),
    });
    setHubForTests(admin.client);
    put(request({ title: 'Fireman' }));
    renderWithI18n(<Requests />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('radio', { name: 'Whole house' }));
    expect(admin.spies.requests).toHaveBeenCalledWith('house');
    expect(admin.spies.events).toHaveBeenCalledWith(
      expect.any(Function),
      expect.any(Function),
      'house',
    );
    expect(await screen.findByText(/Arijit Singh · asked by Mom/)).toBeInTheDocument();
    expect(screen.getByText('Nobody is sharing this song right now')).toBeInTheDocument();
    expect(screen.queryByText('Fireman')).toBeNull();

    // An admin may retry someone else's; the answer lands in the house list, not in their own.
    await user.click(screen.getByRole('button', { name: 'Try again: Tum Hi Ho' }));
    expect(admin.spies.retryRequest).toHaveBeenCalledWith(moms.id);
    expect(await screen.findByText('Requested')).toBeInTheDocument();
    expect(requestsStore.get().has(moms.id)).toBe(false);

    // The house stream keeps the list live.
    act(() =>
      admin.emitHouse({
        type: 'request',
        request: {
          ...moms,
          status: 'downloading',
          progress: { unit: 'percent', done: 10, total: 100 },
        },
      }),
    );
    expect(houseStore.get().requests.get(moms.id)?.status).toBe('downloading');
    expect(await screen.findByText('10% downloaded')).toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: 'Mine' }));
    expect(screen.getByText('Fireman')).toBeInTheDocument();
    expect(screen.queryByText('Tum Hi Ho')).toBeNull();
  });

  it("tells an admin in Whole house when someone else's request is Ready, and only there (F87)", async () => {
    updateSettings({ mode: 'advanced' });
    const moms = request({
      id: '88888888-8888-4888-8888-888888888881',
      title: 'Tum Hi Ho',
      artist: 'Arijit Singh',
      requestedBy: 'u-mom',
      requestedByName: 'Mom',
      status: 'downloading',
    });
    const own = request({ id: '88888888-8888-4888-8888-888888888882', status: 'downloading' });
    const admin = client('admin', {
      requests: vi.fn(async (scope?: string) => (scope === 'house' ? [moms, own] : [own])),
    });
    setHubForTests(admin.client);
    toastStore.set(null);
    renderWithI18n(<Requests />);
    const user = userEvent.setup();
    // In Mine the house stream is closed: nothing about Mom's song reaches this device.
    expect(admin.spies.events).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('radio', { name: 'Whole house' }));
    await screen.findByText(/asked by Mom/);
    act(() => admin.emitHouse({ type: 'request', request: { ...moms, status: 'ready' } }));
    act(() => admin.emitHouse({ type: 'ready', request: { ...moms, status: 'ready' } }));
    expect(toastStore.get()?.message).toBe('Tum Hi Ho is ready for Mom');
    toastStore.set(null);
    // The admin's own request: their own stream says it, the house does not say it twice.
    act(() => admin.emitHouse({ type: 'ready', request: { ...own, status: 'ready' } }));
    expect(toastStore.get()).toBeNull();
  });

  it("keeps a member's Failed in the whole house when the stream beats the retry's answer", async () => {
    updateSettings({ mode: 'advanced' });
    const moms = request({
      id: '88888888-8888-4888-8888-888888888888',
      title: 'Tum Hi Ho',
      requestedBy: 'u-mom',
      requestedByName: 'Mom',
      status: 'failed',
      reason: 'no_candidates',
      updatedAt: '2026-12-12T09:00:00.000Z',
    });
    let emit: (e: HubEvent) => void = () => {};
    const admin = client('admin', {
      requests: vi.fn(async (scope?: string) => (scope === 'house' ? [moms] : [])),
      retryRequest: vi.fn(async () => {
        emit({
          type: 'request',
          request: { ...moms, status: 'failed', updatedAt: '2026-12-12T10:00:00.050Z' },
        });
        return {
          ...moms,
          status: 'requested',
          reason: undefined,
          updatedAt: '2026-12-12T10:00:00.000Z',
        };
      }),
    });
    emit = admin.emitHouse;
    setHubForTests(admin.client);
    renderWithI18n(<Requests />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('radio', { name: 'Whole house' }));
    await user.click(await screen.findByRole('button', { name: 'Try again: Tum Hi Ho' }));
    await act(async () => {});
    expect(houseStore.get().requests.get(moms.id)?.status).toBe('failed');
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.queryByText('Requested')).toBeNull();
  });

  it('shows one row per person when two people asked for the same song', async () => {
    updateSettings({ mode: 'advanced' });
    const moms = request({
      id: '88888888-8888-4888-8888-888888888888',
      title: 'Tum Hi Ho',
      artist: 'Arijit Singh',
      requestedBy: 'u-mom',
      requestedByName: 'Mom',
    });
    const dads = request({
      ...moms,
      id: '99999999-9999-4999-8999-999999999999',
      requestedBy: 'u-dad',
      requestedByName: 'Dad',
    });
    setHubForTests(
      client('admin', {
        requests: vi.fn(async (scope?: string) => (scope === 'house' ? [moms, dads] : [])),
      }).client,
    );
    renderWithI18n(<Requests />);
    await userEvent.setup().click(await screen.findByRole('radio', { name: 'Whole house' }));
    expect(await screen.findByText(/asked by Mom/)).toBeInTheDocument();
    expect(screen.getByText(/asked by Dad/)).toBeInTheDocument();
    expect(screen.getByText('2 requests')).toBeInTheDocument();
  });

  it("opens on the admin's last choice after a reload, per profile", async () => {
    updateSettings({ mode: 'advanced' });
    const house = () =>
      client('admin', { requests: vi.fn(async (scope?: string) => (scope === 'house' ? [] : [])) });
    setHubForTests(house().client);
    const first = renderWithI18n(<Requests />);
    await userEvent.setup().click(await screen.findByRole('radio', { name: 'Whole house' }));
    first.unmount();

    resetHouseForTests();
    setHubForTests(house().client);
    const reloaded = renderWithI18n(<Requests />);
    expect(await screen.findByRole('radio', { name: 'Whole house' })).toBeChecked();
    reloaded.unmount();

    // Another profile on the same device starts on Mine.
    resetHouseForTests();
    setHubForTests(house().client, 'u2');
    renderWithI18n(<Requests />);
    expect(await screen.findByRole('radio', { name: 'Mine' })).toBeChecked();
  });

  it('speaks Gujarati from the lazy namespace', async () => {
    expect(await setLanguage('gu')).toBe(true);
    setHubForTests(client('member').client);
    put(request({ status: 'failed', reason: 'download_failed' }));
    renderWithI18n(<Requests />);
    expect(screen.getByText('ડાઉનલોડ અટકી ગયું')).toBeInTheDocument();
    expect(screen.getByText('નિષ્ફળ')).toBeInTheDocument();
  });
});
