import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as discoveryModule from '../lib/discovery';
import { setLanguage } from '../lib/i18n';
import * as sessionModule from '../lib/session';
import { sessionStore } from '../lib/session';
import { renderApp } from '../test/render';

/** Jellyfin's public info, as `GET /System/Info/Public` answers it. */
const info = (name: string, version = '10.10.7') =>
  new Response(JSON.stringify({ Id: `id-${name}`, ServerName: name, Version: version }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

/**
 * A browser fetch where only the listed origins answer as Jellyfin (any other request fails as a
 * browser's does, with nothing to say why), and `/server-info` answers as the hub when given.
 */
function network(jellyfins: Record<string, string>, hub?: string | null) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', (input: string) => {
    calls.push(input);
    if (input.endsWith('/server-info') && hub !== undefined) {
      return Promise.resolve(new Response(JSON.stringify({ jellyfin: { url: hub } })));
    }
    const origin = Object.keys(jellyfins).find((o) => input === `${o}/System/Info/Public`);
    if (origin) return Promise.resolve(info(jellyfins[origin]!));
    return Promise.reject(new TypeError('Failed to fetch'));
  });
  return calls;
}

const probes = (calls: string[]) =>
  calls.filter((c) => c.endsWith('/System/Info/Public')).map((c) => c.replace(/\/System.*/, ''));

function fakeSignIn() {
  return vi.spyOn(sessionModule, 'signIn').mockImplementation(async (server, credentials) => {
    const session = { server, userId: 'u1', userName: credentials.userName, token: 't' };
    sessionStore.set({
      status: 'signedIn',
      session,
      adapter: null,
      vault: 'encrypted',
      reason: null,
    });
    return session;
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('SignIn', () => {
  it('refuses a non-address and a Quick Connect code; a bare IP and port tries http first and signs in', async () => {
    setLanguage('en');
    const signIn = fakeSignIn();
    const calls = network({ 'http://192.168.1.5:8096': 'Main-HUB' });
    renderApp('/sign-in');
    const user = userEvent.setup();
    const address = await screen.findByRole('textbox', { name: 'Server address' });
    await user.type(address, 'not an address at all');
    await user.type(screen.getByRole('textbox', { name: 'User name' }), 'mom');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(screen.getByRole('alert')).toHaveTextContent('That is not a server address');
    await user.clear(address);
    await user.type(address, '424 242');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(screen.getByRole('alert')).toHaveTextContent('looks like a Quick Connect code');
    expect(signIn).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    // Without a scheme, http on the typed port is tried with https; http answers, so the field is
    // rewritten and the notice shows before any password is sent.
    await user.clear(address);
    await user.type(address, ' 192.168.1.5:8096/web/index.html ');
    await user.type(screen.getByLabelText('Password'), 'pw');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(address).toHaveValue('http://192.168.1.5:8096'));
    expect(probes(calls)).toEqual(['http://192.168.1.5:8096', 'https://192.168.1.5:8096']);
    expect(screen.getByText(/travel over the network unencrypted/)).toBeInTheDocument();
    expect(signIn).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(signIn).toHaveBeenCalledOnce());
    expect(signIn.mock.calls[0]?.[0]?.url).toBe('http://192.168.1.5:8096');
    expect(signIn.mock.calls[0]?.[1]).toEqual({ userName: 'mom', password: 'pw' });
    expect(localStorage.getItem('renaissance.lastServer')).toBe('http://192.168.1.5:8096');
    // Home's heading by name, so the wait outlives the sign-in page's own level 1 heading until the
    // navigation commits; the name ends in ", mom" at every hour, so the clock does not matter.
    expect(await screen.findByRole('heading', { level: 1, name: /, mom$/ })).toBeInTheDocument();
  });

  it('a bare name tries http on 8096 before https, and the first in that order wins', async () => {
    setLanguage('en');
    const calls = network({
      'http://truenas-scale:8096': 'Main-HUB',
      'https://truenas-scale': 'Main-HUB',
    });
    renderApp('/sign-in');
    const user = userEvent.setup();
    const address = await screen.findByRole('textbox', { name: 'Server address' });
    await user.type(address, 'truenas-scale');
    await user.type(screen.getByRole('textbox', { name: 'User name' }), 'mom');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(address).toHaveValue('http://truenas-scale:8096'));
    expect(probes(calls)).toEqual(['http://truenas-scale:8096', 'https://truenas-scale']);
  });

  it('an address that answers nowhere says unreachable and sends nothing', async () => {
    setLanguage('en');
    const signIn = vi.spyOn(sessionModule, 'signIn');
    const calls = network({});
    renderApp('/sign-in');
    const user = userEvent.setup();
    const address = await screen.findByRole('textbox', { name: 'Server address' });
    await user.type(address, '10.255.255.1:8096');
    await user.type(screen.getByRole('textbox', { name: 'User name' }), 'mom');
    await user.type(screen.getByLabelText('Password'), 'pw');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not reach that server');
    expect(probes(calls)).toEqual(['http://10.255.255.1:8096', 'https://10.255.255.1:8096']);
    expect(signIn).not.toHaveBeenCalled();
    expect(address).toHaveValue('10.255.255.1:8096');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled();
  });

  it('a public name answers on https and signs in there, with no notice', async () => {
    setLanguage('en');
    const signIn = fakeSignIn();
    network({ 'https://music.example.com': 'Home' });
    renderApp('/sign-in');
    const user = userEvent.setup();
    await user.type(
      await screen.findByRole('textbox', { name: 'Server address' }),
      'music.example.com',
    );
    await user.type(screen.getByRole('textbox', { name: 'User name' }), 'mom');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(signIn).toHaveBeenCalledOnce());
    expect(signIn.mock.calls[0]?.[0]?.url).toBe('https://music.example.com');
    expect(screen.queryByText(/unencrypted/)).not.toBeInTheDocument();
  });

  it('a typed https address keeps its port; a refusal there is told as an untrusted certificate, with the address', async () => {
    setLanguage('en');
    const signIn = vi.spyOn(sessionModule, 'signIn');
    const calls = network({});
    renderApp('/sign-in');
    const user = userEvent.setup();
    await user.type(
      await screen.findByRole('textbox', { name: 'Server address' }),
      'https://192.168.86.5:40520/',
    );
    await user.type(screen.getByRole('textbox', { name: 'User name' }), 'mom');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('its certificate is not trusted on this device');
    expect(within(alert).getByRole('link', { name: 'https://192.168.86.5:40520' })).toHaveAttribute(
      'href',
      'https://192.168.86.5:40520',
    );
    expect(probes(calls)).toEqual(['https://192.168.86.5:40520']);
    expect(signIn).not.toHaveBeenCalled();
  });

  it('a plain http address blocked on an https page says it needs https', async () => {
    setLanguage('en');
    vi.spyOn(discoveryModule, 'probeAddress').mockImplementation((server) =>
      Promise.resolve(
        server.url.startsWith('http:')
          ? { ok: false, server, failure: 'needsHttps' }
          : { ok: false, server, failure: 'unreachable' },
      ),
    );
    renderApp('/sign-in');
    const user = userEvent.setup();
    await user.type(await screen.findByRole('textbox', { name: 'Server address' }), '192.168.86.5');
    await user.type(screen.getByRole('textbox', { name: 'User name' }), 'mom');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('This address needs https');
    expect(within(alert).getByRole('link')).toHaveAttribute('href', 'http://192.168.86.5:8096');
  });

  it('an explicit http address shows the notice at once; a revoked token lands here with a sentence', async () => {
    setLanguage('en');
    sessionStore.set({
      status: 'signedOut',
      session: null,
      adapter: null,
      vault: null,
      reason: 'expired',
    });
    renderApp('/sign-in');
    const user = userEvent.setup();
    expect(await screen.findByRole('alert')).toHaveTextContent('Your sign-in expired');
    await user.type(
      await screen.findByRole('textbox', { name: 'Server address' }),
      'http://192.168.1.5:8096',
    );
    expect(screen.getByText(/http, not https/)).toBeInTheDocument();
  });

  it('explains wrong credentials, an unreachable server and something that is not Jellyfin', async () => {
    setLanguage('en');
    const { ServerError } = await import('@renaissance/core');
    network({ 'https://music.example.com': 'Home' });
    const signIn = vi
      .spyOn(sessionModule, 'signIn')
      .mockRejectedValueOnce(new ServerError(401, '/Users/AuthenticateByName'))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(new ServerError(500, '/x'));
    renderApp('/sign-in');
    const user = userEvent.setup();
    const address = await screen.findByRole('textbox', { name: 'Server address' });
    await user.type(address, 'https://music.example.com/');
    await user.type(screen.getByRole('textbox', { name: 'User name' }), 'dad');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The user name or password is wrong.',
    );
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText(/could not reach that server/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText(/error \(500\)/)).toBeInTheDocument();
    expect(signIn).toHaveBeenCalledTimes(3);
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('<!doctype html>')));
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText(/it is not Jellyfin/)).toBeInTheDocument();
    // Jellyfin starting up behind a proxy: a server error with its status, not "not Jellyfin".
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('starting', { status: 503 })));
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText(/error \(503\)/)).toBeInTheDocument();
    expect(signIn).toHaveBeenCalledTimes(3);
  });

  it('Quick Connect shows the code, polls, and signs in once approved', async () => {
    setLanguage('en');
    network({ 'https://demo.local': 'Demo' });
    let polls = 0;
    const adapter = {
      quickConnect: {
        enabled: () => Promise.resolve(true),
        initiate: () => Promise.resolve({ code: '424242', secret: 's' }),
        state: () => Promise.resolve(++polls > 1),
      },
    };
    vi.spyOn(sessionModule, 'createAdapter').mockReturnValue(adapter as never);
    const quick = vi
      .spyOn(sessionModule, 'signInWithQuickConnect')
      .mockImplementation(async (server) => {
        const session = { server, userId: 'u1', userName: 'kevin', token: 't' };
        sessionStore.set({
          status: 'signedIn',
          session,
          adapter: null,
          vault: 'encrypted',
          reason: null,
        });
        return session;
      });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderApp('/sign-in');
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.type(await screen.findByRole('textbox', { name: 'Server address' }), 'demo.local');
    await user.click(screen.getByRole('button', { name: 'Use Quick Connect instead' }));
    expect(await screen.findByText('424242')).toBeInTheDocument();
    expect(screen.getByText(/approve the code/)).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(2500);
    await waitFor(() =>
      expect(quick).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://demo.local' }),
        's',
      ),
    );
    vi.useRealTimers();
  });
});

describe('Find my server (F4)', () => {
  it('shows each Jellyfin that answered as a card, and a tap fills the address', async () => {
    setLanguage('en');
    const calls = network(
      { 'http://192.168.86.5:8096': 'Main-HUB', 'http://localhost:8096': 'Laptop' },
      'http://192.168.86.5:8096/',
    );
    renderApp('/sign-in');
    const user = userEvent.setup();
    const address = await screen.findByRole('textbox', { name: 'Server address' });
    await user.click(screen.getByRole('button', { name: 'Find my server' }));
    const found = await screen.findByRole('region', { name: 'Servers found' });
    const cards = within(found).getAllByRole('button');
    expect(cards.map((c) => c.getAttribute('aria-label'))).toEqual([
      'Use Main-HUB at http://192.168.86.5:8096',
      'Use Laptop at http://localhost:8096',
    ]);
    expect(cards[0]).toHaveTextContent('Main-HUB');
    expect(cards[0]).toHaveTextContent('Jellyfin 10.10.7');
    expect(cards[0]).toHaveTextContent('http://192.168.86.5:8096');
    expect(calls.some((c) => c.endsWith('/server-info'))).toBe(true);
    expect(probes(calls)).toContain('http://jellyfin.local:8096');
    await user.click(cards[0]!);
    expect(address).toHaveValue('http://192.168.86.5:8096');
    expect(screen.queryByRole('region', { name: 'Servers found' })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'User name' })).toHaveFocus();
    // The picked address is plain http: the notice says so before anything is sent.
    expect(screen.getByText(/travel over the network unencrypted/)).toBeInTheDocument();
  });

  it('says when nothing answered, and why a saved address failed when it can tell', async () => {
    setLanguage('en');
    localStorage.setItem('renaissance.lastServer', 'https://192.168.86.7');
    network({}, null);
    renderApp('/sign-in');
    const user = userEvent.setup();
    await screen.findByRole('textbox', { name: 'Server address' });
    await user.click(screen.getByRole('button', { name: 'Find my server' }));
    expect(await screen.findByText(/No server answered/)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'https://192.168.86.7' });
    expect(link.closest('p')).toHaveTextContent('its certificate is not trusted on this device');
  });

  it('speaks Gujarati', async () => {
    setLanguage('gu');
    network({ 'http://192.168.86.5:8096': 'Main-HUB' }, 'http://192.168.86.5:8096');
    renderApp('/sign-in');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'મારું સર્વર શોધો' }));
    expect(
      await screen.findByRole('button', { name: 'http://192.168.86.5:8096 પરનું Main-HUB વાપરો' }),
    ).toBeInTheDocument();
    setLanguage('en');
  });
});
