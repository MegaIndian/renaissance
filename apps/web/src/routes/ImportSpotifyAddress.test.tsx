import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { STANDIN_CLIENT_ID } from '../../e2e/lib/spotify-standin';
import { setLanguage } from '../lib/i18n';
import { saveClientId } from '../lib/spotify-import';
import { signInFake } from '../test/fakes';
import { renderApp } from '../test/render';

beforeEach(() => {
  void setLanguage('en');
  localStorage.clear();
});

/** jsdom's default address, http://localhost:3000, is one Spotify refuses as a redirect. */
describe('Sign in with Spotify at an address Spotify refuses', () => {
  it('says why and does not offer the sign-in', async () => {
    signInFake();
    renderApp('/import');
    const panel = await screen.findByRole('region', { name: 'Or sign in with Spotify' });
    expect(panel).toHaveTextContent('Spotify accepts only https addresses, or http on 127.0.0.1');
    expect(
      within(panel).getByRole('button', { name: 'Save and sign in with Spotify' }),
    ).toBeDisabled();
  });

  it('with a saved client id too', async () => {
    signInFake();
    saveClientId(STANDIN_CLIENT_ID);
    renderApp('/import');
    const panel = await screen.findByRole('region', { name: 'Or sign in with Spotify' });
    expect(within(panel).getByRole('button', { name: 'Sign in with Spotify' })).toBeDisabled();
  });
});
