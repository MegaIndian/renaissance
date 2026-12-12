/**
 * Family profiles on one phone (F73, ADR 0041). Each profile is a Jellyfin user on the household's
 * server with its own token (the Keychain), library database, queue, settings, recent searches and
 * listening history (the server's, per user). The list is core's account list (`accounts.ts`, shared
 * with web's several accounts, F3), kept whole in the Keychain (`profilesVault`), with each
 * profile's options (PIN set, kid-safe) beside it (`optionsVault`) and its PIN record (a salted hash
 * and the wrong-try count) in a Keychain item of its own. Nothing here reaches AsyncStorage but the
 * last profile's id and the launch question setting.
 *
 * Switching pauses the song, keeps the queue where it was for that profile, and becomes the other
 * session without signing the first out (`SessionController.switchTo`); `app.ts` then opens that
 * profile's library and restores its queue, paused.
 */
import { createStore } from '@renaissance/core';
import type { Server, Session } from '@renaissance/core';
import {
  accountId,
  accountSession,
  findAccount,
  parseAccountList,
  reconcileAccounts,
  removeAccount,
  signOutAccount,
  upsertAccount,
} from '@renaissance/core/accounts';
import type { AccountList, SavedAccount } from '@renaissance/core/accounts';
import {
  checkPin,
  createPinRecord,
  defaultProfileOptions,
  isExplicit,
  isValidPin,
  shouldAskWhoIsListening,
} from '@renaissance/core/profiles';
import type { Digest, ProfileOptions } from '@renaissance/core/profiles';
import * as Crypto from 'expo-crypto';

import { kidSafeSettledStore, kidSafeStore } from './kid-safe';
import { getItem, hasStoredItems, removeItem, setItem } from './kv';
import { deleteLibrary, libraryStore, refreshLibrary } from './library';
import { swallow } from './log';
import { forgetQueue, getPlayer, handOver } from './player';
import { forgetRecent, recentKey, setRecentScope } from './recent';
import { sessionStore, sessions } from './session';
import { forgetSettings, setSettingsScope, settingsKey } from './settings';
import { keychainVault, optionsVault, pinVault, profilesVault } from './vault';

export interface ProfilesState {
  /** False until the list has been read from the Keychain at launch. */
  ready: boolean;
  list: AccountList;
  /** Each profile's options, by profile id. */
  options: Record<string, ProfileOptions>;
  /** Ask "Who's listening?" at launch when more than one profile is signed in (a device setting). */
  askOnLaunch: boolean;
  /** The picker is wanted now: at launch, or after a sign-out that left other profiles. */
  picking: boolean;
  /**
   * The app opened on a profile with a PIN while others are on the phone: the picker cannot be
   * closed, and staying on that profile asks for its PIN too.
   */
  locked: boolean;
}

const ASK_KEY = 'renaissance.profiles.askOnLaunch';
/** The last active profile's id (not secret), so its settings are read before the first paint. */
const ACTIVE_KEY = 'renaissance.profiles.active';
/** Set on the first launch of an install; its absence with Keychain items means a reinstall. */
const INSTALL_KEY = 'renaissance.installed';

const emptyList: AccountList = { version: 1, active: null, accounts: [] };

const initialState = (): ProfilesState => ({
  ready: false,
  list: emptyList,
  options: {},
  askOnLaunch: true,
  picking: false,
  locked: false,
});

export const profilesStore = createStore<ProfilesState>(initialState());

export const digest: Digest = (text) =>
  Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text);

export { accountId as profileId };

function readOptions(id: string): ProfileOptions {
  return profilesStore.get().options[id] ?? defaultProfileOptions;
}

function nameOf(id: string): string {
  return findAccount(profilesStore.get().list, id)?.userName ?? '';
}

/** Writes to the Keychain run one after another, so an older value never lands after a newer one. */
let saving: Promise<void> = Promise.resolve();
/** False when the Keychain could not be read at launch: what it holds is not overwritten. */
let writable = true;

function keep(task: () => Promise<void>, where: string): void {
  if (!writable) return;
  saving = saving.then(task).catch(swallow(where));
}

function commit(list: AccountList): void {
  profilesStore.set((s) => ({ ...s, list }));
  keep(() => profilesVault.save(list), 'profiles keychain save failed');
}

function writeOptions(id: string, patch: Partial<ProfileOptions>): void {
  const options = { ...profilesStore.get().options, [id]: { ...readOptions(id), ...patch } };
  profilesStore.set((s) => ({ ...s, options }));
  if (activeId() === id) kidSafeStore.set(options[id]!.hideExplicit);
  keep(() => optionsVault.save(options), 'profile options save failed');
}

function forgetOptions(id: string): void {
  const { [id]: _gone, ...options } = profilesStore.get().options;
  profilesStore.set((s) => ({ ...s, options }));
  keep(() => optionsVault.save(options), 'profile options save failed');
}

/** Resolves once everything written so far is in the Keychain (tests, sign-out). */
export function profilesSaved(): Promise<void> {
  return saving;
}

export function activeId(): string | null {
  const session = sessionStore.get().session;
  return session ? accountId(session) : null;
}

let freshInstall = false;

/**
 * Right after the key-value store is hydrated: note whether this is a fresh install. iOS keeps
 * Keychain items when an app is deleted, so a reinstall would otherwise come back signed in to
 * every profile; `wipeIfReinstalled` clears them first.
 */
export function noteInstall(storageRead: boolean): void {
  // Storage that could not be read says nothing about the install: never wipe on that.
  freshInstall = storageRead && !hasStoredItems();
  setItem(INSTALL_KEY, '1');
}

/** On a fresh install, delete what an earlier install left in the Keychain, before any restore. */
export async function wipeIfReinstalled(): Promise<void> {
  if (!freshInstall) return;
  freshInstall = false;
  try {
    const old = parseAccountList(await profilesVault.load());
    for (const account of old.accounts) await pinVault.clear(accountId(account));
    await profilesVault.clear();
    await optionsVault.clear();
    await keychainVault.clear();
  } catch (error) {
    swallow('keychain wipe failed')(error);
  }
}

/** Read the library again in full once it is open (songs cached before ratings carry none). */
function refreshWhenOpen(): void {
  const run = (): boolean => {
    const { ready, sync } = libraryStore.get();
    if (!ready || sync.status === 'loading') return false;
    void refreshLibrary({ full: true });
    return true;
  };
  if (run()) return;
  const unsubscribe = libraryStore.subscribe(() => {
    if (run()) unsubscribe();
  });
}

/** A kid-safe profile's queue keeps no song with an adult rating. */
function dropExplicitFromQueue(): void {
  const player = getPlayer();
  const items = player.snapshot.queue.items;
  for (let i = items.length - 1; i >= 0; i -= 1) if (isExplicit(items[i]!)) player.removeAt(i);
}

/** Point the per-profile stores (settings, recent searches, kid-safe) at this profile. */
function applyActive(id: string | null): void {
  setSettingsScope(id);
  setRecentScope(id);
  const options = id ? readOptions(id) : defaultProfileOptions;
  kidSafeStore.set(options.hideExplicit);
  if (id && options.refresh) {
    writeOptions(id, { refresh: false });
    refreshWhenOpen();
  }
  if (id) setItem(ACTIVE_KEY, id);
  else removeItem(ACTIVE_KEY);
}

/**
 * Before the first paint, once the key-value store is hydrated: read the last profile's settings,
 * and hide explicit songs until its own kid-safe switch is read from the Keychain.
 */
export function prepareProfiles(): void {
  const last = getItem(ACTIVE_KEY);
  if (!last) return;
  setSettingsScope(last);
  setRecentScope(last);
  kidSafeStore.set(true);
  kidSafeSettledStore.set(false);
}

/**
 * The first time a list is made, the one account the phone had becomes the first profile and keeps
 * the settings and recent searches the phone had until now.
 */
function migrate(id: string): void {
  for (const [from, to] of [
    [settingsKey(null), settingsKey(id)],
    [recentKey(null), recentKey(id)],
  ] as const) {
    const value = getItem(from);
    if (value !== null && getItem(to) === null) setItem(to, value);
  }
}

let following = false;

/** Follow the session: a sign-in adds or refreshes its profile, an expiry signs its profile out. */
function follow(): void {
  if (following) return;
  following = true;
  sessionStore.subscribe((state) => {
    if (!profilesStore.get().ready) return;
    const { list } = profilesStore.get();
    if (state.status === 'signedIn' && state.session) {
      const id = accountId(state.session);
      const entry = findAccount(list, id);
      if (entry?.token !== state.session.token || list.active !== id) {
        // The same person signed in again: the token they had here is ended on the server.
        const stale = entry ? accountSession(entry) : null;
        if (stale && stale.token !== state.session.token) {
          void sessions.probe(stale.server).signOut(stale).catch(swallow('old token sign-out'));
        }
        commit(upsertAccount(list, state.session, Date.now()));
      }
      applyActive(id);
    } else if (state.status === 'signedOut') {
      if (list.active) commit(signOutAccount(list, list.active));
      applyActive(null);
    }
  });
}

let starting: Promise<void> | null = null;

/** Read the list once the session is restored; decide whether to ask who is listening. */
export function startProfiles(): Promise<void> {
  starting ??= (async () => {
    let stored: unknown;
    let options: Record<string, ProfileOptions> = {};
    try {
      stored = await profilesVault.load();
      options = await optionsVault.load();
    } catch (error) {
      swallow('profiles keychain read failed')(error);
      // Unreadable is not "never made": nothing is migrated or written over it this run.
      stored = {};
      writable = false;
    }
    const active = sessionStore.get().session;
    const { list, migrated } = reconcileAccounts(stored, active, Date.now());
    if (migrated && active) migrate(accountId(active));
    const askOnLaunch = getItem(ASK_KEY) !== 'false';
    const signedIn = list.accounts.filter((a) => a.token).length;
    const locked = !!active && !!options[accountId(active)]?.pin && signedIn > 1;
    profilesStore.set({
      ready: true,
      list,
      options,
      askOnLaunch,
      picking: locked || shouldAskWhoIsListening(list, askOnLaunch),
      locked,
    });
    const nothing = stored === null && !list.accounts.length;
    if (!nothing && JSON.stringify(list) !== JSON.stringify(stored)) commit(list);
    applyActive(active ? accountId(active) : null);
    kidSafeSettledStore.set(true);
    follow();
    launched();
  })();
  return starting;
}

/** Resolved once `startProfiles` has run at launch. */
let launched: () => void = () => undefined;
let launchedPromise = new Promise<void>((resolve) => {
  launched = resolve;
});

/** Actions wait for the list (and the options that guard it) to be read. */
async function whenReady(): Promise<void> {
  if (profilesStore.get().ready) return;
  await (starting ?? launchedPromise);
}

export function setAskOnLaunch(ask: boolean): void {
  setItem(ASK_KEY, ask ? 'true' : 'false');
  profilesStore.set((s) => ({ ...s, askOnLaunch: ask }));
}

/** The picker was answered (or closed). A locked picker only closes through a switch. */
export function donePicking(): void {
  profilesStore.set((s) => (s.picking && !s.locked ? { ...s, picking: false } : s));
}

/** Become this session: the song pauses and the queue is kept for the profile it belonged to. */
async function become(session: Session): Promise<void> {
  const current = sessionStore.get().session;
  // The same person signing in again keeps their queue playing; only a change of person hands over.
  if (current && accountId(current) !== accountId(session)) handOver();
  await sessions.switchTo(session);
}

function unlock(): void {
  profilesStore.set((s) => ({ ...s, locked: false, picking: false }));
}

/** Sign in as a person (a new profile, or one signed out) on this phone and switch to them. */
export async function signInProfile(
  server: Server,
  credentials: { userName: string; password: string },
): Promise<Session> {
  const session = await sessions.probe(server).signIn(credentials);
  await become(session);
  unlock();
  return session;
}

/** The same, through Quick Connect: another device approved the code. */
export async function quickConnectProfile(server: Server, secret: string): Promise<Session> {
  const session = await sessions.probe(server).quickConnect.authenticate(secret);
  await become(session);
  unlock();
  return session;
}

export type PinResult =
  | { result: 'ok' }
  | { result: 'wrong'; triesLeft: number }
  | { result: 'locked'; retryInMs: number }
  /** The profile has no PIN record (the Keychain lost it): its password is needed instead. */
  | { result: 'missing' };

/** Ask for this person's PIN (their name for the sheet's title). */
export type NeedsPin = { result: 'pin'; id: string; name: string };

function needPin(id: string): NeedsPin {
  return { result: 'pin', id, name: nameOf(id) };
}

/** PIN reads and writes run one at a time, so no check writes an old record over a newer one. */
let checking: Promise<unknown> = Promise.resolve();

function serial<T>(task: () => Promise<T>): Promise<T> {
  const run = checking.then(task);
  checking = run.catch(() => undefined);
  return run;
}

/**
 * The time a lock is measured against: the server's clock when it answers (a phone's clock is a
 * setting anyone can move forward), the phone's when it does not.
 */
async function trustedNow(id: string): Promise<number> {
  const account = findAccount(profilesStore.get().list, id);
  const device = Date.now();
  if (!account) return device;
  // React Native has no `AbortSignal.timeout`: a controller and a timer instead.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch(`${account.server.url}/System/Info/Public`, {
      signal: controller.signal,
    });
    const server = Date.parse(response.headers.get('date') ?? '');
    return Number.isNaN(server) ? device : server;
  } catch {
    return device;
  } finally {
    clearTimeout(timer);
  }
}

export function verifyPin(id: string, pin: string): Promise<PinResult> {
  return serial(async (): Promise<PinResult> => {
    const record = await pinVault.load(id);
    if (!record) return { result: 'missing' };
    const check = await checkPin(record, pin, await trustedNow(id), digest);
    await pinVault.save(id, check.record);
    if (check.result === 'ok') return { result: 'ok' };
    if (check.result === 'wrong') return { result: 'wrong', triesLeft: check.triesLeft };
    return { result: 'locked', retryInMs: check.retryInMs };
  });
}

export type SwitchResult =
  | { result: 'ok'; from: string | null }
  | NeedsPin
  | Exclude<PinResult, { result: 'ok' }>
  | { result: 'signedOut'; account: SavedAccount }
  | { result: 'expired'; account: SavedAccount }
  | { result: 'unknown' };

/**
 * Switch to a profile. One with a PIN answers `pin` until the PIN is given (staying on the profile
 * the app opened on too, while the launch picker is locked); a signed-out one (or one whose token
 * the server ended meanwhile) needs its password on the sign-in screen.
 */
export async function switchProfile(id: string, pin?: string): Promise<SwitchResult> {
  await whenReady();
  const account = findAccount(profilesStore.get().list, id);
  if (!account) return { result: 'unknown' };
  const from = activeId();
  const staying = from === id;
  if (staying && !profilesStore.get().locked) {
    donePicking();
    return { result: 'ok', from };
  }
  const session = accountSession(account);
  if (!session) return { result: 'signedOut', account };
  if (readOptions(id).pin) {
    if (pin === undefined) return needPin(id);
    const check = await verifyPin(id, pin);
    if (check.result === 'missing') return { result: 'signedOut', account };
    if (check.result !== 'ok') return check;
  }
  if (!staying) {
    await become(session);
    if (sessionStore.get().status !== 'signedIn') return { result: 'expired', account };
  }
  unlock();
  return { result: 'ok', from };
}

/** Whether acting on this profile from another one needs its PIN (it has one and is not active). */
export function needsPinFor(id: string): boolean {
  return activeId() !== id && readOptions(id).pin;
}

/**
 * Set the active profile's PIN, or change it given the current one. Only the profile itself can,
 * so another person cannot take over a parent's profile by giving it a PIN of their own.
 */
export async function setPin(
  id: string,
  pin: string,
  currentPin?: string,
): Promise<PinResult | NeedsPin> {
  await whenReady();
  if (activeId() !== id) throw new Error('only the active profile sets its PIN');
  if (!isValidPin(pin)) throw new Error('a PIN is four digits');
  if (readOptions(id).pin) {
    if (currentPin === undefined) return needPin(id);
    const check = await verifyPin(id, currentPin);
    if (check.result !== 'ok' && check.result !== 'missing') return check;
  }
  const record = await createPinRecord(pin, Crypto.randomUUID(), digest);
  await serial(() => pinVault.save(id, record));
  writeOptions(id, { pin: true });
  return { result: 'ok' };
}

/** Remove the active profile's PIN, given the PIN. */
export async function removePin(id: string, pin: string): Promise<PinResult> {
  await whenReady();
  if (activeId() !== id) throw new Error('only the active profile removes its PIN');
  const check = await verifyPin(id, pin);
  if (check.result !== 'ok' && check.result !== 'missing') return check;
  await serial(() => pinVault.clear(id));
  writeOptions(id, { pin: false });
  return { result: 'ok' };
}

/**
 * Profiles that guard kid-safe: those with a PIN that are not kid-safe themselves (a parent).
 * Turning kid-safe off, or removing a kid-safe profile, needs one of their PINs when there is one.
 */
export function guardians(): SavedAccount[] {
  const { list, options } = profilesStore.get();
  return list.accounts.filter((a) => {
    const o = options[accountId(a)];
    return !!o?.pin && !o.hideExplicit;
  });
}

/** The first guardian other than this profile, whose PIN guards its kid-safe switch. */
export function guardianFor(id: string): SavedAccount | undefined {
  return guardians().find((a) => accountId(a) !== id);
}

/** Whose PIN an action on this profile needs: a guardian's, the profile's own, or none. */
function pinOwnerFor(id: string, guardedByParent: boolean): string | null {
  const guardian = guardedByParent ? guardianFor(id) : undefined;
  if (guardian) return accountId(guardian);
  return needsPinFor(id) ? id : null;
}

async function passGuard(owner: string | null, pin?: string): Promise<SwitchResult | PinResult> {
  if (!owner) return { result: 'ok' };
  if (pin === undefined) return needPin(owner);
  return verifyPin(owner, pin);
}

/**
 * Turn kid-safe on or off for a profile. Off needs a guardian's PIN when there is a guardian other
 * than this profile; on (or off with no guardian) needs the profile's own PIN when it has one and is
 * not the active profile, so no one makes a parent kid-safe to take away their guard.
 */
export async function setHideExplicit(
  id: string,
  hide: boolean,
  pin?: string,
): Promise<SwitchResult | PinResult> {
  await whenReady();
  if (!findAccount(profilesStore.get().list, id)) return { result: 'unknown' };
  const guard = await passGuard(pinOwnerFor(id, !hide), pin);
  if (guard.result !== 'ok') return guard;
  const active = activeId() === id;
  writeOptions(id, { hideExplicit: hide, ...(hide && !active ? { refresh: true } : {}) });
  if (hide && active) {
    dropExplicitFromQueue();
    refreshWhenOpen();
  }
  return { result: 'ok' };
}

/** Delete what a profile left on this phone: its library copy and saved queue (F86). */
function forgetLocalData(account: SavedAccount): void {
  void deleteLibrary({
    server: account.server,
    userId: account.userId,
    userName: account.userName,
    token: 'unused',
  });
  forgetQueue(account.userId);
}

/**
 * Sign a profile out: its token is ended on the server and removed here, with its library copy and
 * queue; the profile and its options stay in the list to sign in again. Another profile with a PIN
 * needs its PIN.
 */
export async function signOutProfile(id: string, pin?: string): Promise<SwitchResult | PinResult> {
  const account = findAccount(profilesStore.get().list, id);
  if (!account) {
    // The list is not read yet (the Keychain is slow at launch): the active session still signs out.
    if (activeId() !== id) return { result: 'unknown' };
    await sessions.signOut();
    return { result: 'ok' };
  }
  await whenReady();
  const guard = await passGuard(pinOwnerFor(id, false), pin);
  if (guard.result !== 'ok') return guard;
  return signOutUnguarded(account);
}

async function signOutUnguarded(account: SavedAccount): Promise<SwitchResult> {
  const id = accountId(account);
  const session = accountSession(account);
  commit(signOutAccount(profilesStore.get().list, id));
  if (activeId() === id) {
    // `app.ts` deletes the library and queue of a session the user signed out of.
    await sessions.signOut();
    const others = profilesStore.get().list.accounts.some((a) => a.token);
    if (others) profilesStore.set((s) => ({ ...s, picking: true }));
  } else {
    if (session) {
      void sessions.probe(session.server).signOut(session).catch(swallow('server sign-out'));
    }
    forgetLocalData(account);
  }
  return { result: 'ok', from: activeId() };
}

/**
 * Sign out and forget the profile: its options, PIN, settings and recent searches go too. A
 * kid-safe profile needs a guardian's PIN (so it cannot come back without kid-safe), any other
 * profile with a PIN its own, unless it is the active one.
 */
export async function removeProfile(id: string, pin?: string): Promise<SwitchResult | PinResult> {
  await whenReady();
  const account = findAccount(profilesStore.get().list, id);
  if (!account) return { result: 'unknown' };
  const guard = await passGuard(pinOwnerFor(id, readOptions(id).hideExplicit), pin);
  if (guard.result !== 'ok') return guard;
  if (account.token) await signOutUnguarded(account);
  commit(removeAccount(profilesStore.get().list, id));
  forgetOptions(id);
  forgetSettings(id);
  forgetRecent(id);
  await serial(() => pinVault.clear(id)).catch(swallow('pin clear failed'));
  if (getItem(ACTIVE_KEY) === id) removeItem(ACTIVE_KEY);
  return { result: 'ok' };
}

/** For tests. */
export function resetProfilesForTests(): void {
  starting = null;
  launchedPromise = new Promise<void>((resolve) => {
    launched = resolve;
  });
  saving = Promise.resolve();
  checking = Promise.resolve();
  writable = true;
  freshInstall = false;
  profilesStore.set(initialState());
  kidSafeStore.set(false);
  kidSafeSettledStore.set(true);
}
