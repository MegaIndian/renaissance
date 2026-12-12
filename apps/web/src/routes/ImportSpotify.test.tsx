// @vitest-environment-options {"url": "http://127.0.0.1:5173/"}
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { STANDIN_CLIENT_ID, createSpotifyStandin } from '../../e2e/lib/spotify-standin';
import type { StandinTrack } from '../../e2e/lib/spotify-standin';
import { setLanguage } from '../lib/i18n';
import {
  finishSignIn,
  saveClientId,
  signOutSpotify,
  spotifyRedirectUri,
  spotifyToken,
  startSignIn,
} from '../lib/spotify-import';
import { sessionStore } from '../lib/session';
import { signInFake } from '../test/fakes';
import { renderApp } from '../test/render';

const song = (name: string, artist = 'Kevin MacLeod'): StandinTrack => ({
  name,
  artists: [artist],
  album: 'Royalty Free',
  durationMs: 120_000,
});

function standin() {
  return createSpotifyStandin({
    redirectUris: [spotifyRedirectUri()],
    playlists: [
      {
        id: 'road',
        name: 'Road Trip',
        own: true,
        tracks: [song('Sneaky Snitch'), song('Not Here', 'Nobody')],
      },
      { id: 'gym', name: 'Gym', own: true, tracks: [song('Carefree')] },
      { id: 'top', name: 'Top 50', own: false, tracks: [song('Hit', 'Star')] },
    ],
    liked: [song('Monkeys Spinning Monkeys')],
    artists: ['Kevin MacLeod', 'Lee Rosevere'],
  });
}

async function signInToSpotify(s: ReturnType<typeof standin>): Promise<void> {
  let authorize = '';
  await startSignIn(STANDIN_CLIENT_ID, (url) => {
    authorize = url;
  });
  const back = new URL(
    (await s.handle({ method: 'GET', url: authorize })).headers['location'] ?? '',
  );
  expect(await finishSignIn(back.search, { fetch: s.fetch })).toEqual({ kind: 'signedIn' });
}

beforeEach(() => {
  void setLanguage('en');
  signOutSpotify();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe('Sign in with Spotify on the import screen', () => {
  it('without a client id, explains the Spotify app and shows the exact redirect address; a bad id is refused', async () => {
    signInFake();
    renderApp('/import');
    const user = userEvent.setup();
    const panel = await screen.findByRole('region', { name: 'Or sign in with Spotify' });
    expect(within(panel).getByTestId('spotify-redirect')).toHaveTextContent(
      `${location.origin}/import`,
    );
    expect(panel).toHaveTextContent('developer.spotify.com/dashboard');
    expect(panel).toHaveTextContent('No client secret is needed');
    const input = within(panel).getByRole('textbox', { name: 'Spotify Client ID' });
    await user.type(input, 'not-an-id');
    await user.click(within(panel).getByRole('button', { name: 'Save and sign in with Spotify' }));
    expect(within(panel).getByRole('alert')).toHaveTextContent('32 letters and digits');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(localStorage.getItem('renaissance.spotify.clientId')).toBeNull();
  });

  it('a sign-in that cannot start (no Web Crypto) says so', async () => {
    signInFake();
    saveClientId(STANDIN_CLIENT_ID);
    vi.spyOn(crypto.subtle, 'digest').mockRejectedValue(new TypeError('no subtle'));
    renderApp('/import');
    const user = userEvent.setup();
    const panel = await screen.findByRole('region', { name: 'Or sign in with Spotify' });
    await user.click(within(panel).getByRole('button', { name: 'Sign in with Spotify' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('could not start');
    expect(within(panel).getByRole('button', { name: 'Sign in with Spotify' })).toBeEnabled();
    vi.restoreAllMocks();
  });

  it('with a saved client id, offers the sign-in and a way to change the id', async () => {
    signInFake();
    saveClientId(STANDIN_CLIENT_ID);
    renderApp('/import');
    const user = userEvent.setup();
    const panel = await screen.findByRole('region', { name: 'Or sign in with Spotify' });
    expect(within(panel).getByRole('button', { name: 'Sign in with Spotify' })).toBeEnabled();
    await user.click(within(panel).getByRole('button', { name: 'Use another Client ID' }));
    expect(within(panel).getByRole('textbox', { name: 'Spotify Client ID' })).toBeVisible();
    expect(localStorage.getItem('renaissance.spotify.clientId')).toBeNull();
  });

  it('a forged answer in the address is refused before any code is exchanged', async () => {
    signInFake();
    saveClientId(STANDIN_CLIENT_ID);
    renderApp('/import?code=abc&state=forged');
    const panel = await screen.findByRole('region', { name: 'Or sign in with Spotify' });
    expect(await within(panel).findByRole('alert')).toHaveTextContent('did not come from this tab');
  });

  it('signed in: picks playlists, Liked Songs and artists, reviews each playlist in turn, then favourites artists', async () => {
    const { calls } = signInFake();
    const s = standin();
    vi.stubGlobal('fetch', s.fetch);
    await signInToSpotify(s);
    renderApp('/import');
    const user = userEvent.setup();
    const panel = await screen.findByRole('region', { name: 'Or sign in with Spotify' });

    await within(panel).findByRole('group', { name: 'Playlists (2)' });
    const start = within(panel).getByRole('button', { name: /^Import \d+ choice/ });
    expect(start).toBeDisabled();
    expect(within(panel).getByText("1 followed playlist can't be read")).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Select all playlists' }));
    await user.click(within(panel).getByRole('checkbox', { name: /Liked Songs/ }));
    await user.click(within(panel).getByRole('checkbox', { name: /Followed artists/ }));
    await user.click(within(panel).getByRole('button', { name: 'Import 4 choices' }));

    // Road Trip first: the CSV import's review, one playlist of three.
    expect(await screen.findByRole('heading', { name: 'Road Trip (1 of 3)' })).toBeVisible();
    expect(screen.getByText('1 of 2 songs are in your library')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Playlist name' })).toHaveValue('Road Trip');
    await user.click(screen.getByRole('button', { name: 'Create playlist with 1 song' }));
    expect(await screen.findByRole('heading', { name: 'Gym (2 of 3)' })).toBeVisible();
    expect(calls.playlists).toEqual(['create Road Trip t1']);

    await user.click(screen.getByRole('button', { name: 'Skip this playlist' }));
    expect(await screen.findByRole('heading', { name: 'Liked Songs (3 of 3)' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Create playlist with 1 song' }));

    // Then the followed artists: Kevin MacLeod is in the library, Lee Rosevere is not.
    expect(await screen.findByText('1 of 2 followed artists are in your library')).toBeVisible();
    expect(screen.getByText('Lee Rosevere')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Favourite 1 artist' }));
    await waitFor(() => expect(calls.favorites).toEqual([{ id: 'a1', favorite: true }]));
    expect(await screen.findByText('Favourite')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Favourite \d artist/ })).not.toBeInTheDocument();
    expect(calls.playlists).toEqual(['create Road Trip t1', 'create Liked Songs t4']);

    await user.click(screen.getByRole('button', { name: 'Back to import' }));
    expect(await screen.findByTestId('import-drop')).toBeVisible();
  });

  it('a cancelled read goes back to the picker with the same choices ticked', async () => {
    signInFake();
    const s = standin();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      // The playlist's songs never come, so the read can be cancelled half way.
      if (String(input).includes('/items')) return new Promise<Response>(() => undefined);
      return s.fetch(input, init);
    });
    await signInToSpotify(s);
    renderApp('/import');
    const user = userEvent.setup();
    const panel = await screen.findByRole('region', { name: 'Or sign in with Spotify' });
    await user.click(await within(panel).findByRole('checkbox', { name: /Road Trip/ }));
    await user.click(within(panel).getByRole('checkbox', { name: /Liked Songs/ }));
    await user.click(within(panel).getByRole('button', { name: 'Import 2 choices' }));
    await user.click(await within(panel).findByRole('button', { name: 'Cancel' }));
    expect(within(panel).getByRole('checkbox', { name: /Road Trip/ })).toBeChecked();
    expect(within(panel).getByRole('checkbox', { name: /Liked Songs/ })).toBeChecked();
    expect(within(panel).getByRole('checkbox', { name: /Gym/ })).not.toBeChecked();
  });

  it('signing out of Spotify drops the token and returns to the sign-in', async () => {
    signInFake();
    const s = standin();
    vi.stubGlobal('fetch', s.fetch);
    await signInToSpotify(s);
    saveClientId(STANDIN_CLIENT_ID);
    renderApp('/import');
    const user = userEvent.setup();
    const panel = await screen.findByRole('region', { name: 'Or sign in with Spotify' });
    await user.click(await within(panel).findByRole('button', { name: 'Sign out of Spotify' }));
    expect(within(panel).getByRole('button', { name: 'Sign in with Spotify' })).toBeVisible();
  });

  it('the token belongs to the Renaissance session it was won in', async () => {
    signInFake();
    const s = standin();
    vi.stubGlobal('fetch', s.fetch);
    await signInToSpotify(s);
    expect(spotifyToken()).not.toBeNull();
    const { session } = sessionStore.get();
    if (!session) throw new Error('no session');
    sessionStore.set({ ...sessionStore.get(), session: { ...session, userId: 'someone-else' } });
    expect(spotifyToken()).toBeNull();
  });

  it('a Spotify account the app refuses (403) is told about User Management', async () => {
    signInFake();
    const s = standin();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
      new URL(String(input)).pathname === '/v1/me'
        ? new Response('', { status: 403 })
        : s.fetch(input, init),
    );
    await signInToSpotify(s);
    renderApp('/import');
    const panel = await screen.findByRole('region', { name: 'Or sign in with Spotify' });
    expect(await within(panel).findByRole('alert')).toHaveTextContent('User Management');
  });

  it('reads in Gujarati too', async () => {
    void setLanguage('gu');
    signInFake();
    renderApp('/import');
    expect(
      await screen.findByRole('region', { name: 'અથવા Spotify થી સાઇન ઇન કરો' }),
    ).toBeVisible();
  });
});
