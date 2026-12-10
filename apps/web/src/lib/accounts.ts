/**
 * Several servers and accounts in one browser (F3, ADR 0015). Its own chunk, started by whatever
 * first shows accounts (the switcher, signed in; the sign-in screen; Settings): the shell keeps
 * restoring the one active session as before, and this module keeps the list of saved accounts
 * beside it in the vault.
 *
 * - A sign-in adds an entry instead of replacing the one in use (it follows the session store, so
 *   the sign-in screen and Quick Connect need nothing of their own).
 * - Switching saves nothing new: the vault's session becomes the chosen entry's, the shell swaps
 *   the adapter and the library cache (`app.ts`), and this module puts that entry's own streaming
 *   quality and volume back. The song stops; the toast's Undo switches back and plays on.
 * - Each entry's namespace is `accountId`: its library database, its queue, and its prefs here.
 *
 * The strings live in their own i18n namespace (`accounts`), English bundled with this chunk and
 * Gujarati fetched with it when that is the language.
 */
import { createStore } from '@renaissance/core';
import type { Session } from '@renaissance/core';
import {
  accountId,
  accountSession,
  activateAccount,
  applyAccountPrefs,
  emptyAccountList,
  findAccount,
  parseAccountList,
  parseAccountPrefs,
  prefsFrom,
  reconcileAccounts,
  removeAccount,
  signOutAccount,
  upsertAccount,
} from '@renaissance/core/accounts';
import type { AccountList, AccountPrefs, SavedAccount } from '@renaissance/core/accounts';
import en from '@renaissance/core/locales/accounts/en';

import { i18n } from './i18n';
import { deleteLibrary } from './library';
import { debug, swallow } from './log';
import { forgetQueue, getPlayer, savePosition, saveWasPlaying } from './player';
import { adopt, broadcastSignedOut, createAdapter, sessionStore, signOut } from './session';
import { settingsStore, updateSettings } from './settings';
import { toast } from './toast';
import { readRecord, saveSession, writeRecord } from './vault';

/** The vault record of the saved accounts, beside the session's and kept the same way (ADR 0008). */
const RECORD = 'accounts';

/**
 * The stored list; `undefined` when none was ever saved (the first run after the update). Where the
 * browser refuses storage, the list in memory: the accounts then last as long as the page.
 */
async function loadAccountsRecord(): Promise<unknown> {
  try {
    return (await readRecord(RECORD, (value) => value))?.value;
  } catch (error) {
    debug('accounts read failed', error);
    return accountsStore.get();
  }
}

function saveAccountsRecord(list: AccountList): Promise<unknown> {
  return writeRecord(RECORD, JSON.stringify(list));
}

export { accountId } from '@renaissance/core/accounts';
export type { SavedAccount } from '@renaissance/core/accounts';

/**
 * The i18n namespace of this feature's strings. Gujarati renderings worth a native speaker's look:
 * `servers.inUse` is ચાલુ ("on, running", the word the app uses for active things) rather than a
 * literal "in use"; `toast.switched` is the short હવે {{name}} ("now {{name}}"); "account" is ખાતું,
 * as in the main catalog's `settings.account`, though some speakers say એકાઉન્ટ.
 */
export const NS = 'accounts';

i18n.addResourceBundle('en', NS, en, true, true);

function loadGujarati(language: string): void {
  if (language !== 'gu' || i18n.hasResourceBundle('gu', NS)) return;
  void import('@renaissance/core/locales/accounts/gu')
    .then((m) => i18n.addResourceBundle('gu', NS, m.default, true, true))
    .catch(swallow('accounts strings load failed'));
}
loadGujarati(i18n.language);
i18n.on('languageChanged', loadGujarati);

/** The saved accounts as last read or written. */
export const accountsStore = createStore<AccountList>(emptyAccountList);

const PREFS_KEY = 'renaissance.account';

function prefsKey(id: string): string {
  return `${PREFS_KEY}.${id}`;
}

/** An entry's streaming quality and volume (nothing secret: localStorage). */
export function loadPrefs(id: string): AccountPrefs {
  try {
    const raw = localStorage.getItem(prefsKey(id));
    return raw ? parseAccountPrefs(JSON.parse(raw)) : {};
  } catch {
    return {};
  }
}

function savePrefs(id: string, prefs: AccountPrefs): void {
  try {
    localStorage.setItem(prefsKey(id), JSON.stringify(prefs));
  } catch (error) {
    debug('account prefs save failed', error);
  }
}

function forgetPrefs(id: string): void {
  try {
    localStorage.removeItem(prefsKey(id));
  } catch {
    /* nothing to forget */
  }
}

/** The entry whose prefs the settings and the player show now; changes are kept under it. */
let activeId: string | null = null;

function currentVolume(): number {
  return getPlayer().snapshot.volume;
}

function keepPrefs(): void {
  if (activeId) savePrefs(activeId, prefsFrom(settingsStore.get(), currentVolume()));
}

/** Show this entry's own quality and volume; a new entry starts at the defaults. */
function applyPrefs(id: string): void {
  activeId = id;
  const { settings, volume } = applyAccountPrefs(settingsStore.get(), loadPrefs(id));
  updateSettings(settings);
  getPlayer().setVolume(volume);
  keepPrefs();
}

/** Writes go one after another, each on the list as stored, so two quick changes never cross. */
let writing: Promise<unknown> = Promise.resolve();

function update(change: (list: AccountList) => AccountList): Promise<AccountList> {
  const next = writing.then(async () => {
    const list = change(parseAccountList(await loadAccountsRecord()));
    accountsStore.set(list);
    await saveAccountsRecord(list).catch(swallow('accounts save failed'));
    return list;
  });
  writing = next.catch(() => undefined);
  return next;
}

/** Read the list again (another tab may have changed it). */
export function refreshAccounts(): Promise<AccountList> {
  return update((list) => list);
}

let started: Promise<void> | null = null;

/** Resolves once the shell has read the vault (`restoreSession`): the session is known. */
function restored(): Promise<void> {
  return new Promise((resolve) => {
    if (sessionStore.get().status !== 'loading') return resolve();
    const unsubscribe = sessionStore.subscribe((state) => {
      if (state.status === 'loading') return;
      unsubscribe();
      resolve();
    });
  });
}

/**
 * Once per page, after the vault is read: the list is made to agree with the session the shell
 * restored. On the first run after the update there is no list, only the one session: it becomes
 * the first entry and today's quality and volume move under its namespace. Then it follows the
 * session: a sign-in adds or refreshes an entry, a sign-out or a revoked token drops its token.
 */
export function startAccounts(): Promise<void> {
  started ??= restored()
    .then(async () => {
      const state = sessionStore.get();
      const active = state.status === 'signedIn' ? state.session : null;
      // Followed from here on: a change while the vault is read below queues its write behind it.
      follow(active);
      let migrated = false;
      const reconciled = writing.then(async () => {
        const raw = await loadAccountsRecord();
        const result = reconcileAccounts(raw ?? null, active, Date.now());
        migrated = result.migrated;
        accountsStore.set(result.list);
        await saveAccountsRecord(result.list).catch(swallow('accounts save failed'));
      });
      writing = reconciled.catch(() => undefined);
      await reconciled;
      if (active && sessionStore.get().session === active) {
        const id = accountId(active);
        if (migrated) {
          // The volume this browser remembered (the player put it on when it was made) and today's
          // quality become this entry's own.
          activeId = id;
          keepPrefs();
        } else applyPrefs(id);
      }
      settingsStore.subscribe(keepPrefs);
      let lastVolume = currentVolume();
      getPlayer().subscribe((snapshot) => {
        if (snapshot.queue.items.length) {
          const userId = sessionStore.get().session?.userId;
          if (userId) lastPlace = { userId, position: snapshot.position };
        }
        if (snapshot.volume === lastVolume) return;
        lastVolume = snapshot.volume;
        keepPrefs();
      });
    })
    .catch((error: unknown) => {
      // Tried again by the next screen that shows accounts.
      started = null;
      debug('accounts start failed', error);
    });
  return started;
}

/** Where the song of the account in use last was, for an account signed in over it. */
let lastPlace: { userId: string; position: number } | null = null;

function follow(initial: Session | null): void {
  let last = initial;
  sessionStore.subscribe((state) => {
    const session = state.status === 'signedIn' ? state.session : null;
    if (session === last || state.status === 'loading') return;
    const before = last;
    last = session;
    if (session) {
      const id = accountId(session);
      if (before && before.userId !== session.userId) {
        // Another account signed in over this one: when it comes back, its song waits for Play at
        // the place it had (the shell cleared the player before this heard of the change).
        saveWasPlaying(before.userId, false);
        if (lastPlace?.userId === before.userId) savePosition(before.userId, lastPlace.position);
      }
      void update((list) => upsertAccount(list, session, Date.now()));
      if (activeId !== id) applyPrefs(id);
    } else {
      activeId = null;
      if (before)
        void update((list) => signOutAccount(list, accountId(before))).then(keepActiveSession);
    }
  });
}

/**
 * The vault holds one session record and a sign-out clears it. When another tab had switched this
 * browser to another account meanwhile, the list still names that one active: its record is
 * written back, so the other tab does not come up signed out on its next load.
 */
function keepActiveSession(list: AccountList): void {
  const active = findAccount(list, list.active);
  const session = active ? accountSession(active) : null;
  if (session) void saveSession(session).catch(swallow('vault save failed'));
}

function label(account: Pick<SavedAccount, 'userName' | 'server'>): {
  name: string;
  server: string;
} {
  return { name: account.userName, server: account.server.name };
}

const t = (key: string, options?: Record<string, unknown>): string =>
  i18n.t(key, { ns: NS, ...options });

/**
 * Switch to a saved, signed-in account. The current song stops, with a toast whose Undo switches
 * back and plays on from where it stopped. `resume`: play the restored queue (the Undo).
 */
export async function switchAccount(
  id: string,
  options: { resume?: boolean } = {},
): Promise<boolean> {
  await startAccounts();
  const list = await refreshAccounts();
  const target = findAccount(list, id);
  const session = target ? accountSession(target) : null;
  const before = sessionStore.get().session;
  if (!target || !session) {
    if (target) toast(t('toast.failed', label(target)), { tone: 'danger' });
    return false;
  }
  if (before && accountId(before) === id) return true;
  const player = getPlayer();
  const { status, queue, position } = player.snapshot;
  const wasPlaying = status === 'playing' || status === 'loading';
  if (before) {
    // The song stops now, and where it was is kept for coming back (paused, unless by the Undo).
    player.pause();
    if (queue.items.length) savePosition(before.userId, position);
  }
  // The entry left keeps its quality and volume; the one switched to gets its own back once the
  // session changes (`follow`), after the shell stopped the song.
  keepPrefs();
  // Read by the queue restore of the entry switched to: the Undo carries on playing there.
  if (options.resume) saveWasPlaying(session.userId, true);
  try {
    await adopt(session.server, session);
  } catch (error) {
    debug('switch failed', error);
    toast(t('toast.failed', label(target)), { tone: 'danger' });
    return false;
  }
  await update((l) => activateAccount(l, id, Date.now()));
  const previous = before ? accountId(before) : null;
  toast(t(wasPlaying ? 'toast.switchedStopped' : 'toast.switched', label(target)), {
    ...(previous ? { undo: () => void switchAccount(previous, { resume: wasPlaying }) } : {}),
  });
  return true;
}

/**
 * Delete what this browser keeps for an entry: its library copy, queue and session mood. The queue
 * and mood are the Jellyfin user's, so they stay while another entry (the same server under another
 * address) still has that user.
 */
function forgetLocalData(account: SavedAccount): void {
  void deleteLibrary({ ...account, token: account.token ?? '' });
  const shared = accountsStore
    .get()
    .accounts.some((a) => a.userId === account.userId && accountId(a) !== accountId(account));
  if (shared) return;
  forgetQueue(account.userId);
  try {
    // The session mood's state (`mood.ts`) for this user.
    localStorage.removeItem(`renaissance.mood.${account.userId}`);
  } catch {
    /* nothing to forget */
  }
}

/**
 * Sign out one account. The one in use signs out as before (the shell clears it and its data, and
 * the sign-in screen offers the others); another one has its token ended on its server, its library
 * copy and queue deleted here, and stays in the list to sign in again.
 */
export async function signOutOf(id: string): Promise<void> {
  await startAccounts();
  const current = sessionStore.get().session;
  const list = await refreshAccounts();
  const account = findAccount(list, id);
  if (!account) return;
  if (current && accountId(current) === id) {
    await signOut();
    await update((l) => signOutAccount(l, id));
  } else {
    await update((l) => signOutAccount(l, id));
    const session = accountSession(account);
    if (session) {
      broadcastSignedOut(session, null);
      forgetLocalData(account);
      void createAdapter(session.server).signOut(session).catch(swallow('server sign-out failed'));
    }
  }
  toast(t('toast.signedOut', label(account)));
}

/** Forget an account: signed out first when it is signed in, then gone from the list with its prefs. */
export async function removeSavedAccount(id: string): Promise<void> {
  await startAccounts();
  const list = await refreshAccounts();
  const account = findAccount(list, id);
  if (!account) return;
  const current = sessionStore.get().session;
  if (current && accountId(current) === id) await signOut();
  else if (account.token) {
    const session = accountSession(account);
    if (session) {
      broadcastSignedOut(session, null);
      void createAdapter(session.server).signOut(session).catch(swallow('server sign-out failed'));
    }
  }
  forgetLocalData(account);
  forgetPrefs(id);
  await update((l) => removeAccount(l, id));
  toast(t('toast.removed', label(account)));
}

/** For tests: forget the start so the next call reads the vault again. */
export function resetAccountsForTests(): void {
  started = null;
  activeId = null;
  writing = Promise.resolve();
  accountsStore.set(emptyAccountList);
}
