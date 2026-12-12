import type { HubClient } from '@renaissance/core';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { requestsStore, setHubForTests } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { request } from '../test/hub';
import { renderWithI18n } from '../test/render';
import { Requests } from './Requests';

afterEach(() => setHubForTests(null));

describe('Requests tab', () => {
  it('says so when nothing has been requested', () => {
    setLanguage('en');
    setHubForTests(null);
    renderWithI18n(<Requests />);
    expect(screen.getByText('Nothing requested yet')).toBeInTheDocument();
  });

  it('lists requests newest first with where each one is, and retries a failed one', async () => {
    setLanguage('en');
    const retried = request({
      id: '33333333-3333-4333-8333-333333333333',
      title: 'Halo',
      artist: 'Beyoncé',
      status: 'requested',
    });
    const retryRequest = vi.fn().mockResolvedValue(retried);
    setHubForTests({ retryRequest } as unknown as HubClient);
    requestsStore.set(
      new Map(
        [
          request({
            title: 'Fireman',
            status: 'downloading',
            createdAt: '2026-12-05T10:00:00.000Z',
          }),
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
          request({
            id: '44444444-4444-4444-8444-444444444444',
            title: 'Gone',
            status: 'cancelled',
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
        ].map((r) => [r.id, r]),
      ),
    );
    renderWithI18n(<Requests />);
    expect(screen.getByText('3 requests')).toBeInTheDocument();
    const items = screen.getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringContaining('Starboy'),
      expect.stringContaining('Fireman'),
      expect.stringContaining('Halo'),
    ]);
    expect(screen.getByText('The Weeknd · Ready')).toBeInTheDocument();
    expect(screen.getByText(/Lil Wayne · On its way · Downloading/)).toBeInTheDocument();
    expect(screen.getByText("Beyoncé · Couldn't find it")).toBeInTheDocument();
    expect(screen.queryByText('Gone')).toBeNull();
    expect(screen.queryByText('RAPSTAR')).toBeNull();

    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(retryRequest).toHaveBeenCalledWith('33333333-3333-4333-8333-333333333333');
    expect(await screen.findByText(/Beyoncé · On its way · Waiting its turn/)).toBeInTheDocument();
  });

  it("names the import a song was requested from, only this profile's own", () => {
    setLanguage('en');
    setHubForTests({} as unknown as HubClient, 'u1');
    requestsStore.set(
      new Map(
        [
          request({
            title: 'Fireman',
            imports: [
              { name: 'Mom mix', profile: 'u2' },
              { name: 'Road trip', profile: 'u1' },
            ],
          }),
          request({
            id: '22222222-2222-4222-8222-222222222222',
            title: 'Halo',
            artist: 'Beyoncé',
            imports: [{ name: 'Mom mix', profile: 'u2' }],
          }),
          request({ id: '33333333-3333-4333-8333-333333333333', title: 'Starboy' }),
        ].map((r) => [r.id, r]),
      ),
    );
    renderWithI18n(<Requests />);
    expect(screen.getByText('From import: Road trip')).toBeInTheDocument();
    expect(screen.queryByText('From import: Mom mix')).not.toBeInTheDocument();
    expect(screen.getAllByText(/From import/)).toHaveLength(1);
  });
});
