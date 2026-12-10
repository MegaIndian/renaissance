import type { Session } from '@renaissance/core';
import {
  accountId,
  emptyAccountList,
  signOutAccount,
  upsertAccount,
} from '@renaissance/core/accounts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';

import * as accounts from '../lib/accounts';
import { accountsStore } from '../lib/accounts';
import { setLanguage } from '../lib/i18n';
import { sessionStore } from '../lib/session';
import { SignIn } from '../routes/SignIn';
import { renderWithI18n } from '../test/render';
import { setViewport } from '../test/setup';
import { ServersSection } from './ServersSection';
import { Sidebar } from './Sidebar';

/**
 * The actions are the accounts module's (tested in `lib/accounts.test.ts`); here, who calls them.
 * Spied for the whole file, so a screen still settling after its test never reaches the real ones.
 */
let spies: {
  switchAccount: MockInstance<typeof accounts.switchAccount>;
  signOutOf: MockInstance<typeof accounts.signOutOf>;
  removeSavedAccount: MockInstance<typeof accounts.removeSavedAccount>;
};
beforeAll(() => {
  vi.spyOn(accounts, 'startAccounts').mockResolvedValue(undefined);
  vi.spyOn(accounts, 'refreshAccounts').mockImplementation(() =>
    Promise.resolve(accounts.accountsStore.get()),
  );
  spies = {
    switchAccount: vi.spyOn(accounts, 'switchAccount').mockResolvedValue(true),
    signOutOf: vi.spyOn(accounts, 'signOutOf').mockResolvedValue(undefined),
    removeSavedAccount: vi.spyOn(accounts, 'removeSavedAccount').mockResolvedValue(undefined),
  };
});
afterAll(() => vi.restoreAllMocks());
beforeEach(() => {
  for (const spy of Object.values(spies)) spy.mockClear();
});

function spyActions() {
  return spies;
}

const home: Session = {
  server: {
    id: 'music.home:8096',
    kind: 'jellyfin',
    name: 'music.home',
    url: 'https://music.home:8096',
  },
  userId: 'u-sahil',
  userName: 'Sahil',
  token: 'tok-home',
};
const family: Session = {
  server: {
    id: 'jf.family.net',
    kind: 'jellyfin',
    name: 'jf.family.net',
    url: 'https://jf.family.net',
  },
  userId: 'u-mom',
  userName: 'Mom',
  token: 'tok-family',
};
const kid: Session = { ...home, userId: 'u-kid', userName: 'Kid', token: 'tok-kid' };

function saved(): void {
  let list = upsertAccount(emptyAccountList, kid, 1);
  list = signOutAccount(list, accountId(kid));
  list = upsertAccount(list, family, 2);
  list = upsertAccount(list, home, 3);
  accountsStore.set(list);
  sessionStore.set({
    status: 'signedIn',
    session: home,
    adapter: null,
    vault: 'encrypted',
    reason: null,
  });
}

describe('the account switcher', () => {
  afterEach(() => {
    void setLanguage('en');
  });

  it('switches in two taps from the sidebar: one opens, one picks', async () => {
    const { switchAccount } = spyActions();
    saved();
    renderWithI18n(<Sidebar />);
    const user = userEvent.setup();
    // Tap one.
    await user.click(
      await screen.findByRole('button', { name: 'Switch account, now Sahil on music.home' }),
    );
    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: /Sahil on music.home/ })).toBeDisabled();
    expect(
      within(menu).getByRole('menuitem', { name: 'Kid on music.home, signed out' }),
    ).toBeEnabled();
    // Tap two.
    await user.click(within(menu).getByRole('menuitem', { name: 'Mom on jf.family.net' }));
    expect(switchAccount).toHaveBeenCalledWith(accountId(family));
  });

  it('stays out of the way with one saved account', async () => {
    spyActions();
    accountsStore.set(upsertAccount(emptyAccountList, home, 1));
    sessionStore.set({
      status: 'signedIn',
      session: home,
      adapter: null,
      vault: 'encrypted',
      reason: null,
    });
    renderWithI18n(<Sidebar />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('button', { name: /Switch account/ })).toBeNull();
  });

  it('opens the sign-in screen filled in for a signed-out account', async () => {
    const { switchAccount } = spyActions();
    saved();
    setViewport(400);
    renderWithI18n(
      <Routes>
        <Route path="/" element={<Sidebar />} />
        <Route path="/sign-in" element={<SignIn />} />
      </Routes>,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Switch account/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Kid on music.home, signed out' }));
    expect(await screen.findByRole('heading', { name: 'Add an account' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Server address' })).toHaveValue(
      'https://music.home:8096',
    );
    expect(screen.getByRole('textbox', { name: 'User name' })).toHaveValue('Kid');
    // The other signed-in account is one tap away from here too.
    await user.click(screen.getByRole('button', { name: 'Continue as Mom on jf.family.net' }));
    expect(switchAccount).toHaveBeenCalledWith(accountId(family));
  });
});

describe('Servers and accounts in Settings', () => {
  afterEach(() => {
    void setLanguage('en');
  });

  it('lists every account with the one in use marked, and acts on each', async () => {
    const { switchAccount, signOutOf, removeSavedAccount } = spyActions();
    saved();
    renderWithI18n(<ServersSection />);
    const user = userEvent.setup();
    const section = screen.getByRole('region', { name: 'Servers and accounts' });
    const items = within(section).getAllByRole('listitem');
    expect(items.map((li) => within(li).getByText(/^(Sahil|Mom|Kid)$/).textContent)).toEqual([
      'Sahil',
      'Mom',
      'Kid',
    ]);
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringContaining('In use'),
      expect.not.stringContaining('Signed out'),
      expect.stringContaining('Signed out'),
    ]);
    expect(items[0]).toHaveAttribute('aria-current', 'true');
    const mom = within(section).getByRole('group', { name: 'Actions for Mom on jf.family.net' });
    await user.click(within(mom).getByRole('button', { name: 'Switch' }));
    expect(switchAccount).toHaveBeenCalledWith(accountId(family));
    // The buttons wait while an action runs.
    const signOutButton = within(mom).getByRole('button', { name: 'Sign out this account' });
    await waitFor(() => expect(signOutButton).toBeEnabled());
    await user.click(signOutButton);
    await waitFor(() => expect(signOutOf).toHaveBeenCalledWith(accountId(family)));
    await waitFor(() => expect(within(mom).getByRole('button', { name: 'Remove' })).toBeEnabled());
    // Remove asks once more, and Cancel leaves it.
    await user.click(within(mom).getByRole('button', { name: 'Remove' }));
    expect(screen.getByText('Remove Mom on jf.family.net from this browser?')).toBeInTheDocument();
    const momItem = items[1] as HTMLElement;
    await user.click(within(momItem).getByRole('button', { name: 'Cancel' }));
    expect(removeSavedAccount).not.toHaveBeenCalled();
    await user.click(within(momItem).getByRole('button', { name: 'Remove' }));
    await user.click(within(momItem).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(removeSavedAccount).toHaveBeenCalledWith(accountId(family)));
    // The signed-out one signs in again; the one in use has no Switch.
    const kidGroup = within(section).getByRole('group', { name: 'Actions for Kid on music.home' });
    expect(within(kidGroup).getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    const sahil = within(section).getByRole('group', { name: 'Actions for Sahil on music.home' });
    expect(within(sahil).queryByRole('button', { name: 'Switch' })).toBeNull();
    expect(within(section).getByRole('button', { name: 'Add an account' })).toBeInTheDocument();
  });

  it('shows the strings in Gujarati', async () => {
    spyActions();
    saved();
    await setLanguage('gu');
    renderWithI18n(<ServersSection />);
    expect(await screen.findByRole('heading', { name: 'સર્વર અને ખાતાં' })).toBeInTheDocument();
    expect(screen.getByText('ચાલુ')).toBeInTheDocument();
    await setLanguage('en');
  });
});
