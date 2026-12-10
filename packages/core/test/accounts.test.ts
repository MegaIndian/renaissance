import { describe, expect, it } from 'vitest';

import {
  accountId,
  accountSession,
  activateAccount,
  applyAccountPrefs,
  emptyAccountList,
  orderedAccounts,
  parseAccountList,
  parseAccountPrefs,
  prefsFrom,
  reconcileAccounts,
  removeAccount,
  signOutAccount,
  upsertAccount,
} from '../src/accounts';
import enAccounts from '../src/i18n/locales/en/accounts.json';
import guAccounts from '../src/i18n/locales/gu/accounts.json';
import type { Session } from '../src/server-adapter';
import { defaultSettings } from '../src/settings';

const home: Session = {
  server: {
    id: 'music.home:8096',
    kind: 'jellyfin',
    name: 'music.home',
    url: 'https://music.home:8096',
  },
  userId: 'u-sahil',
  userName: 'Sahil',
  token: 't1',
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
  token: 't2',
};
const kid: Session = { ...home, userId: 'u-kid', userName: 'Kid', token: 't3' };

function keysOf(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([k, v]) =>
    typeof v === 'object' && v !== null
      ? keysOf(v as Record<string, unknown>, `${prefix}${k}.`)
      : [`${prefix}${k}`],
  );
}

describe('the saved accounts list', () => {
  it('names each entry by its server and user, so two users on one server are two entries', () => {
    expect(accountId(home)).toBe('music.home:8096:u-sahil');
    expect(accountId(kid)).not.toBe(accountId(home));
    expect(accountId(family)).toBe('jf.family.net:u-mom');
  });

  it('a sign-in adds an entry instead of replacing the one in use, and makes it active', () => {
    let list = upsertAccount(emptyAccountList, home, 1);
    list = upsertAccount(list, family, 2);
    expect(list.accounts.map(accountId)).toEqual([accountId(home), accountId(family)]);
    expect(list.active).toBe(accountId(family));
    // The same server and user again updates its entry in place (a new token, a new name).
    list = upsertAccount(list, { ...home, token: 't9', userName: 'Sahil P' }, 3);
    expect(list.accounts).toHaveLength(2);
    expect(list.accounts[0]).toMatchObject({ token: 't9', userName: 'Sahil P', lastUsed: 3 });
    expect(list.active).toBe(accountId(home));
  });

  it('switches only to a signed-in entry', () => {
    let list = upsertAccount(upsertAccount(emptyAccountList, home, 1), family, 2);
    list = activateAccount(list, accountId(home), 5);
    expect(list.active).toBe(accountId(home));
    expect(list.accounts[0]?.lastUsed).toBe(5);
    const signedOut = signOutAccount(list, accountId(family));
    expect(activateAccount(signedOut, accountId(family), 6)).toBe(signedOut);
    expect(activateAccount(signedOut, 'nobody', 6)).toBe(signedOut);
  });

  it('sign out keeps the entry without its token; remove forgets it', () => {
    let list = upsertAccount(upsertAccount(emptyAccountList, home, 1), family, 2);
    list = signOutAccount(list, accountId(family));
    expect(list.active).toBeNull();
    const mom = list.accounts.find((a) => a.userId === 'u-mom');
    expect(mom).toBeDefined();
    expect(mom && 'token' in mom).toBe(false);
    expect(mom && accountSession(mom)).toBeNull();
    const sahil = list.accounts.find((a) => a.userId === 'u-sahil');
    expect(sahil && accountSession(sahil)).toEqual(home);
    list = activateAccount(list, accountId(home), 3);
    list = removeAccount(list, accountId(home));
    expect(list.active).toBeNull();
    expect(list.accounts.map(accountId)).toEqual([accountId(family)]);
    expect(removeAccount(list, 'nobody')).toBe(list);
    expect(signOutAccount(list, 'nobody')).toBe(list);
  });

  it('lists the active entry first, then the latest used', () => {
    let list = upsertAccount(emptyAccountList, home, 1);
    list = upsertAccount(list, family, 3);
    list = upsertAccount(list, kid, 2);
    expect(orderedAccounts(list).map((a) => a.userName)).toEqual(['Kid', 'Mom', 'Sahil']);
  });

  it('reads a damaged record entry by entry and never names a signed-out entry active', () => {
    const good = upsertAccount(upsertAccount(emptyAccountList, home, 1), family, 2);
    const raw = JSON.parse(JSON.stringify(good)) as { accounts: unknown[]; active: string };
    raw.accounts.push({ server: { id: 'x' }, userId: '' }, raw.accounts[0]);
    expect(parseAccountList(raw)).toEqual(good);
    expect(parseAccountList({ ...raw, active: 'gone' }).active).toBeNull();
    expect(parseAccountList(signOutAccount(good, accountId(family))).active).toBeNull();
    expect(parseAccountList({ ...good, active: accountId(family) }).active).toBe(accountId(family));
    expect(parseAccountList(null)).toEqual(emptyAccountList);
    expect(parseAccountList('nonsense')).toEqual(emptyAccountList);
    expect(parseAccountList({ version: 2, accounts: [] })).toEqual(emptyAccountList);
  });
});

describe('migration from the single session', () => {
  it('turns the one session kept until now into the first entry, active, once', () => {
    const first = reconcileAccounts(null, home, 10);
    expect(first.migrated).toBe(true);
    expect(first.list).toEqual({
      version: 1,
      active: accountId(home),
      accounts: [{ ...home, lastUsed: 10 }],
    });
    // The next run finds the list and leaves it alone.
    const again = reconcileAccounts(JSON.parse(JSON.stringify(first.list)), home, 20);
    expect(again.migrated).toBe(false);
    expect(again.list).toEqual(first.list);
  });

  it('a first run signed out makes an empty list and migrates nothing', () => {
    expect(reconcileAccounts(undefined, null, 1)).toEqual({
      list: emptyAccountList,
      migrated: false,
    });
  });

  it('signs out the active entry when the app comes back without its session (token revoked)', () => {
    const list = upsertAccount(upsertAccount(emptyAccountList, family, 1), home, 2);
    const { list: after, migrated } = reconcileAccounts(list, null, 3);
    expect(migrated).toBe(false);
    expect(after.active).toBeNull();
    expect(after.accounts.find((a) => a.userId === 'u-sahil')?.token).toBeUndefined();
    expect(after.accounts.find((a) => a.userId === 'u-mom')?.token).toBe('t2');
  });

  it('repairs a list that missed a sign-in or a new token, without dropping the others', () => {
    const list = upsertAccount(emptyAccountList, home, 1);
    const repaired = reconcileAccounts(list, family, 5);
    expect(repaired.migrated).toBe(false);
    expect(repaired.list.accounts.map(accountId)).toEqual([accountId(home), accountId(family)]);
    expect(repaired.list.active).toBe(accountId(family));
    const fresh = reconcileAccounts(repaired.list, { ...home, token: 'new' }, 6);
    expect(fresh.list.active).toBe(accountId(home));
    expect(fresh.list.accounts[0]?.token).toBe('new');
  });
});

describe('settings kept per server', () => {
  it('takes the quality per network, the override and the volume; the rest stays per device', () => {
    const settings = {
      ...defaultSettings,
      mode: 'advanced' as const,
      wifiQuality: 'high' as const,
      cellularQuality: 'low' as const,
      network: 'cellular' as const,
    };
    const prefs = prefsFrom(settings, 0.4);
    expect(prefs).toEqual({
      wifiQuality: 'high',
      cellularQuality: 'low',
      network: 'cellular',
      volume: 0.4,
    });
    expect(prefsFrom(settings, 3).volume).toBe(1);
    // A muted entry comes back just audible: a phone has no slider to raise it.
    expect(applyAccountPrefs(defaultSettings, { volume: 0 }).volume).toBe(0.05);
    const other = applyAccountPrefs({ ...defaultSettings, mode: 'advanced' }, prefs);
    expect(other.settings).toEqual({ ...settings });
    expect(other.volume).toBe(0.4);
  });

  it('a new entry starts at the defaults, not with the previous entry’s choices', () => {
    const current = { ...defaultSettings, wifiQuality: 'low' as const, theme: 'dark' as const };
    const fresh = applyAccountPrefs(current, {});
    expect(fresh.settings).toEqual({ ...defaultSettings, theme: 'dark' });
    expect(fresh.volume).toBe(1);
  });

  it('reads stored prefs field by field', () => {
    expect(parseAccountPrefs({ wifiQuality: 'medium', volume: 7, network: 'moon' })).toEqual({
      wifiQuality: 'medium',
    });
    expect(parseAccountPrefs('x')).toEqual({});
    expect(parseAccountPrefs(null)).toEqual({});
  });
});

describe('the accounts strings', () => {
  it('gu has every key en has, and the names stay in Latin letters', () => {
    expect(keysOf(guAccounts).sort()).toEqual(keysOf(enAccounts).sort());
    expect(guAccounts.accounts.switcher.item).toContain('{{name}}');
    expect(guAccounts.accounts.switcher.item).toContain('{{server}}');
  });
});
