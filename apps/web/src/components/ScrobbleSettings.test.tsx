import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HubClientError } from '@renaissance/core';
import type { HubClient } from '@renaissance/core';
import type { ScrobbleStatus } from '@renaissance/core/scrobble';

import { setHubForTests } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { scrobbleSend } from '../test/hub';
import { renderApp } from '../test/render';
import { signInFake } from '../test/fakes';
import { lastfmCallback } from './ScrobbleSettings';

const base: ScrobbleStatus = {
  enabled: true,
  lastfm: { available: true, connected: false },
  listenbrainz: { connected: false },
  queued: 0,
};

function scrobbleHub(start: ScrobbleStatus = base) {
  let status = start;
  const set = (next: Partial<ScrobbleStatus>) => (status = { ...status, ...next });
  const api = {
    status: vi.fn(async () => status),
    setEnabled: vi.fn(async ({ enabled }: { enabled: boolean }) => set({ enabled })),
    lastfmConnect: vi.fn(async () => ({ url: 'http://lastfm.test/auth?api_key=k' })),
    lastfmSession: vi.fn(async () =>
      set({ lastfm: { available: true, connected: true, user: 'sahil-fm' } }),
    ),
    listenBrainzConnect: vi.fn(async (token: string) => {
      if (token !== 'good-token') throw new HubClientError(400, 'listenbrainz_token');
      return set({ listenbrainz: { connected: true, user: 'sahil-lb' } });
    }),
    disconnect: vi.fn(async (service: 'lastfm' | 'listenbrainz') =>
      set({
        [service]:
          service === 'lastfm' ? { available: true, connected: false } : { connected: false },
      }),
    ),
    nowPlaying: vi.fn(async () => undefined),
    listen: vi.fn(async () => ({ result: 'queued' as const })),
  };
  const client = {
    url: 'http://hub.test',
    requests: vi.fn(async () => []),
    events: vi.fn(() => () => undefined),
    send: scrobbleSend(api),
  };
  setHubForTests(client as unknown as HubClient, 'u1');
  return api;
}

describe('Settings, Scrobbling', () => {
  afterEach(() => {
    setHubForTests(null);
  });

  it('says so when the hub has no Last.fm key, and connects ListenBrainz with a token it never shows again', async () => {
    setLanguage('en');
    signInFake();
    const hub = scrobbleHub({ ...base, lastfm: { available: false, connected: false } });
    renderApp('/settings');
    expect(await screen.findByText(/This hub has no Last.fm API key/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect Last.fm' })).not.toBeInTheDocument();
    const user = userEvent.setup();
    const input = screen.getByLabelText('User token');
    expect(input).toHaveAttribute('type', 'password');
    await user.type(input, 'wrong');
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    expect(await screen.findByText(/ListenBrainz did not accept that token/)).toBeInTheDocument();
    // A failed try keeps what was pasted.
    expect(screen.getByLabelText('User token')).toHaveValue('wrong');
    await user.clear(screen.getByLabelText('User token'));
    await user.type(screen.getByLabelText('User token'), 'good-token');
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    expect(await screen.findByText('Connected as sahil-lb')).toBeInTheDocument();
    expect(hub.listenBrainzConnect).toHaveBeenLastCalledWith('good-token');
    expect(screen.queryByLabelText('User token')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('good-token');
    expect(screen.getByText('Nothing scrobbled yet')).toBeInTheDocument();
  });

  it('sends the browser to Last.fm with this screen as the way back', async () => {
    setLanguage('en');
    signInFake();
    const hub = scrobbleHub();
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign, origin: 'http://app.test' });
    try {
      renderApp('/settings');
      await userEvent.setup().click(await screen.findByRole('button', { name: 'Connect Last.fm' }));
      await waitFor(() => expect(assign).toHaveBeenCalledWith('http://lastfm.test/auth?api_key=k'));
      expect(hub.lastfmConnect).toHaveBeenCalledWith(lastfmCallback('http://app.test'));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('finishes the Last.fm connection on the way back, once', async () => {
    setLanguage('en');
    signInFake();
    const hub = scrobbleHub();
    renderApp('/settings?scrobble=lastfm&state=abc&token=t0k');
    expect(await screen.findByText('Connected as sahil-fm')).toBeInTheDocument();
    expect(hub.lastfmSession).toHaveBeenCalledTimes(1);
    expect(hub.lastfmSession).toHaveBeenCalledWith('t0k', 'abc');
  });

  it('shows the last scrobble, the queue and trouble in plain words, and disconnects', async () => {
    setLanguage('en');
    signInFake();
    const hub = scrobbleHub({
      enabled: true,
      lastfm: {
        available: true,
        connected: true,
        user: 'sahil-fm',
        lastScrobble: 'Fireman — Lil Wayne',
        lastScrobbleAt: '2026-12-11T20:00:00.000Z',
        error: 'reconnect',
      },
      listenbrainz: { connected: true, user: 'sahil-lb', error: 'unreachable' },
      queued: 3,
    });
    renderApp('/settings');
    expect(await screen.findByText(/Last scrobble: Fireman — Lil Wayne/)).toBeInTheDocument();
    expect(screen.getByText(/Last.fm no longer accepts this connection/)).toBeInTheDocument();
    expect(screen.getByText(/ListenBrainz could not be reached/)).toBeInTheDocument();
    expect(screen.getByText('3 scrobbles waiting to be sent')).toBeInTheDocument();
    await userEvent.setup().click(screen.getAllByRole('button', { name: 'Disconnect' })[0]!);
    await waitFor(() => expect(hub.disconnect).toHaveBeenCalledWith('lastfm'));
    expect(await screen.findByRole('button', { name: 'Connect Last.fm' })).toBeInTheDocument();
  });

  it('turns scrobbling off for this profile', async () => {
    setLanguage('en');
    signInFake();
    const hub = scrobbleHub();
    renderApp('/settings');
    const box = await screen.findByRole('checkbox', { name: /Scrobble what I play/ });
    expect(box).toBeChecked();
    await userEvent.setup().click(box);
    await waitFor(() => expect(hub.setEnabled).toHaveBeenCalledWith({ enabled: false }));
    await waitFor(() => expect(box).not.toBeChecked());
  });

  it('says scrobbling needs the hub when there is none', async () => {
    setLanguage('en');
    signInFake();
    setHubForTests(null);
    renderApp('/settings');
    expect(await screen.findByText(/Scrobbling needs the hub/)).toBeInTheDocument();
  });

  it('fits Gujarati', async () => {
    signInFake();
    scrobbleHub();
    await setLanguage('gu');
    renderApp('/settings');
    expect(await screen.findByText('હું જે વગાડું તે સ્ક્રોબલ કરો')).toBeInTheDocument();
    await setLanguage('en');
  });
});
