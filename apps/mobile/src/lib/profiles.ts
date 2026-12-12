/**
 * Family profiles on one phone (F73, ADR 0041). Each profile is a Jellyfin user on the household's
 * server with its own token (the Keychain), library database, queue, settings, recent searches and
 * listening history (the server's, per user). The list is core's account list (`accounts.ts`, shared
 * with web's several accounts, F3), kept whole in the Keychain (`profilesVault`); a profile's
 * options (PIN set, kid-safe) are not secret and live in the app's key-value store, and its PIN
 * record (a salted hash and the wrong-try count) is a Keychain item of its own.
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
  reconcileAccounts,
  removeAccount,
  signOutAccount,
  upsertAccount,
} from '@renaissance/core/accounts';
import type { AccountList, SavedAccount } from '@renaissance/core/accounts';
import {
  checkPin,
  createPinRecord,
  isValidPin,
  parseProfileOptions,
  shouldAskWhoIsListening,
} from '@renaissance/core/profiles';
import type { Digest, ProfileOptions } from '@renaissance/core/profiles';
import * as Crypto from 'expo-crypto';

import { kidSafeStore } from './kid-safe';
import { getItem, removeItem, setItem } from './kv';
import { deleteLibrary } from './library';
import { swallow } from './log';
import { forgetQueue, handOver } from './player';
import { forgetRecent, recentKey, setRecentScope } from './recent';
import { sessionStore, sessions } from './session';
import { forgetSettings, setSettingsScope, settingsKey } from './settings';
import { pinVault, profilesVault } from './vault';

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
}

const OPTIONS_PREFIX = 'renaissance.profile.';
const ASK_KEY = 'renaissance.profiles.askOnLaunch';
/** The last active profile's id (not secret), so its settings are read before the first paint. */
const ACTIVE_KEY = 'renaissance.profiles.active';

const emptyList: AccountList = { version: 1, active: null, accounts: [] };

export const profilesStore = createStore<ProfilesState>({
  ready: false,
  list: emptyList,
  options: {},
  askOnLaunch: true,
  picking: false,
});

export const digest: Digest = (text) =>
  Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text);

export { accountId as profileId };

function readOptions(id: string): ProfileOptions {
  try {
    return parseProfileOptions(JSON.parse(getItem(OPTIONS_PREFIX + id) ?? '{}'));
  } catch {
    return parseProfileOptions({});
  }
}

function optionsFor(list: AccountList): Record<string, ProfileOptions> {
  return Object.fromEntries(list.accounts.map((a) => [accountId(a), readOptions(accountId(a))]));
}

function writeOptions(id: string, patch: Partial<ProfileOptions>): void {
  const next = { ...readOptions(id), ...patch };
  setItem(OPTIONS_PREFIX + id, JSON.stringify(next));
  profilesStore.set((s) => ({ ...s, options: { ...s.options, [id]: next } }));
  if (activeId() === id) kidSafeStore.set(next.hideExplicit);
}

function readAskOnLaunch(): boolean {
  return getItem(ASK_KEY) !== 'false';
}

/** Writes to the Keychain run one after another, so an older list never lands after a newer one. */
let saving: Promise<void> = Promise.resolve();

function commit(list: AccountList): void {
  profilesStore.set((s) => ({ ...s, list, options: optionsFor(list) }));
  saving = saving
    .then(() => profilesVault.save(list))
    .catch(swallow('profiles keychain save failed'));
}

/** Resolves once every list written so far is in the Keychain (tests, sign-out). */
export function profilesSaved(): Promise<void> {
  return saving;
}

export function activeId(): string | null {
  const session = sessionStore.get().session;
  return session ? accountId(session) : null;
}

/** Point the per-profile stores (settings, recent searches, kid-safe) at this profile. */
function applyActive(id: string | null): void {
  setSettingsScope(id);
  setRecentScope(id);
  kidSafeStore.set(id ? readOptions(id).hideExplicit : false);
  if (id) setItem(ACTIVE_KEY, id);
  else removeItem(ACTIVE_KEY);
}

/**
 * Before the first paint, once the key-value store is hydrated: read the last profile's settings
 * and kid-safe switch, so the first frame is in its theme and shows only what it may see.
 */
export function prepareProfiles(): void {
  const last = getItem(ACTIVE_KEY);
  if (last) applyActive(last);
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
    } else if (state.status === 'signedOut' && list.active) {
      commit(signOutAccount(list, list.active));
    }
  });
}

let starting: Promise<void> | null = null;

/** Read the list once the session is restored; decide whether to ask who is listening. */
export function startProfiles(): Promise<void> {
  starting ??= (async () => {
    let stored: unknown;
    try {
      stored = await profilesVault.load();
    } catch (error) {
      swallow('profiles keychain read failed')(error);
      // Unreadable is not "never made": no migration over a list the Keychain is holding back.
      stored = {};
    }
    const active = sessionStore.get().session;
    const { list, migrated } = reconcileAccounts(stored, active, Date.now());
    if (migrated && active) migrate(accountId(active));
    const askOnLaunch = readAskOnLaunch();
    profilesStore.set({
      ready: true,
      list,
      options: optionsFor(list),
      askOnLaunch,
      picking: shouldAskWhoIsListening(list, askOnLaunch),
    });
    if (JSON.stringify(list) !== JSON.stringify(stored)) commit(list);
    if (active) applyActive(accountId(active));
    follow();
  })();
  return starting;
}

export function setAskOnLaunch(ask: boolean): void {
  setItem(ASK_KEY, ask ? 'true' : 'false');
  profilesStore.set((s) => ({ ...s, askOnLaunch: ask }));
}

/** The picker was answered (or closed). */
export function donePicking(): void {
  profilesStore.set((s) => (s.picking ? { ...s, picking: false } : s));
}

/** Become this session: the song pauses and the queue is kept for the profile it belonged to. */
async function become(session: Session): Promise<void> {
  if (sessionStore.get().session) handOver();
  await sessions.switchTo(session);
}

/** Sign in as a person (a new profile, or one signed out) on this phone and switch to them. */
export async function signInProfile(
  server: Server,
  credentials: { userName: string; password: string },
): Promise<Session> {
  const session = await sessions.probe(server).signIn(credentials);
  await become(session);
  return session;
}

/** The same, through Quick Connect: another device approved the code. */
export async function quickConnectProfile(server: Server, secret: string): Promise<Session> {
  const session = await sessions.probe(server).quickConnect.authenticate(secret);
  await become(session);
  return session;
}

export type PinResult =
  | { result: 'ok' }
  | { result: 'wrong'; triesLeft: number }
  | { result: 'locked'; retryInMs: number }
  /** The profile has no PIN record (the Keychain lost it): its password is needed instead. */
  | { result: 'missing' };

/** Checks run one at a time, so two quick tries cannot both read the same wrong-try count. */
let checking: Promise<unknown> = Promise.resolve();

export function verifyPin(id: string, pin: string): Promise<PinResult> {
  const run = checking.then(async (): Promise<PinResult> => {
    const record = await pinVault.load(id);
    if (!record) return { result: 'missing' };
    const check = await checkPin(record, pin, Date.now(), digest);
    await pinVault.save(id, check.record);
    if (check.result === 'ok') return { result: 'ok' };
    if (check.result === 'wrong') return { result: 'wrong', triesLeft: check.triesLeft };
    return { result: 'locked', retryInMs: check.retryInMs };
  });
  checking = run.catch(() => undefined);
  return run;
}

export type SwitchResult =
  | { result: 'ok'; from: string | null }
  | { result: 'pin' }
  | Exclude<PinResult, { result: 'ok' }>
  | { result: 'signedOut'; account: SavedAccount }
  | { result: 'expired'; account: SavedAccount }
  | { result: 'unknown' };

/**
 * Switch to a profile. One with a PIN answers `pin` until the PIN is given; a signed-out one (or
 * one whose token the server ended meanwhile) needs its password on the sign-in screen.
 */
export async function switchProfile(id: string, pin?: string): Promise<SwitchResult> {
  const account = findAccount(profilesStore.get().list, id);
  if (!account) return { result: 'unknown' };
  const from = activeId();
  if (from === id) {
    donePicking();
    return { result: 'ok', from };
  }
  const session = accountSession(account);
  if (!session) return { result: 'signedOut', account };
  if (readOptions(id).pin) {
    if (pin === undefined) return { result: 'pin' };
    const check = await verifyPin(id, pin);
    if (check.result === 'missing') return { result: 'signedOut', account };
    if (check.result !== 'ok') return check;
  }
  await become(session);
  if (sessionStore.get().status !== 'signedIn') return { result: 'expired', account };
  donePicking();
  return { result: 'ok', from };
}

/** Whether acting on this profile from another one needs its PIN (it has one and is not active). */
export function needsPinFor(id: string): boolean {
  return activeId() !== id && readOptions(id).pin;
}

/** Set or change the active profile's PIN. Only the profile itself can. */
export async function setPin(id: string, pin: string): Promise<void> {
  if (activeId() !== id) throw new Error('only the active profile sets its PIN');
  if (!isValidPin(pin)) throw new Error('a PIN is four digits');
  const record = await createPinRecord(pin, Crypto.randomUUID(), digest);
  await pinVault.save(id, record);
  writeOptions(id, { pin: true });
}

/** Remove the active profile's PIN, given the PIN. */
export async function removePin(id: string, pin: string): Promise<PinResult> {
  if (activeId() !== id) throw new Error('only the active profile removes its PIN');
  const check = await verifyPin(id, pin);
  if (check.result !== 'ok' && check.result !== 'missing') return check;
  await pinVault.clear(id);
  writeOptions(id, { pin: false });
  return { result: 'ok' };
}

/**
 * Profiles that guard kid-safe: those with a PIN that are not kid-safe themselves (a parent).
 * Turning kid-safe off on any profile needs one of their PINs, when there is one.
 */
export function guardians(): SavedAccount[] {
  const { list, options } = profilesStore.get();
  return list.accounts.filter((a) => {
    const o = options[accountId(a)];
    return !!o?.pin && !o.hideExplicit;
  });
}

/**
 * Turn kid-safe on or off for a profile. On is always allowed. Off needs a guardian's PIN (the
 * first guardian in the list) when there is a guardian other than this profile itself.
 */
export async function setHideExplicit(
  id: string,
  hide: boolean,
  guardianPin?: string,
): Promise<SwitchResult | PinResult> {
  if (!findAccount(profilesStore.get().list, id)) return { result: 'unknown' };
  if (!hide) {
    const guardian = guardians().find((a) => accountId(a) !== id);
    if (guardian) {
      if (guardianPin === undefined) return { result: 'pin' };
      const check = await verifyPin(accountId(guardian), guardianPin);
      if (check.result !== 'ok') return check;
    }
  }
  writeOptions(id, { hideExplicit: hide });
  return { result: 'ok' };
}

/** Delete what a profile left on this phone: its library copy and saved queue (F86). */
function forgetLocalData(session: Session | null, account: SavedAccount): void {
  void deleteLibrary(
    session ?? {
      server: account.server,
      userId: account.userId,
      userName: account.userName,
      token: 'x',
    },
  );
  forgetQueue(account.userId);
}

/**
 * Sign a profile out: its token is ended on the server and removed here, with its library copy and
 * queue; the profile stays in the list to sign in again. Another profile with a PIN needs its PIN.
 */
export async function signOutProfile(id: string, pin?: string): Promise<SwitchResult | PinResult> {
  const account = findAccount(profilesStore.get().list, id);
  if (!account) {
    // The list is not read yet (the Keychain is slow at launch): the active session still signs out.
    if (activeId() !== id) return { result: 'unknown' };
    await sessions.signOut();
    return { result: 'ok' };
  }
  if (needsPinFor(id)) {
    if (pin === undefined) return { result: 'pin' };
    const check = await verifyPin(id, pin);
    if (check.result !== 'ok') return check;
  }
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
    forgetLocalData(session, account);
  }
  return { result: 'ok' };
}

/** Sign out and forget the profile: its options, PIN, settings and recent searches go too. */
export async function removeProfile(id: string, pin?: string): Promise<SwitchResult | PinResult> {
  const account = findAccount(profilesStore.get().list, id);
  if (!account) return { result: 'unknown' };
  if (account.token) {
    const out = await signOutProfile(id, pin);
    if (out.result !== 'ok') return out;
  } else if (needsPinFor(id)) {
    if (pin === undefined) return { result: 'pin' };
    const check = await verifyPin(id, pin);
    if (check.result !== 'ok') return check;
  }
  commit(removeAccount(profilesStore.get().list, id));
  removeItem(OPTIONS_PREFIX + id);
  forgetSettings(id);
  forgetRecent(id);
  await pinVault.clear(id).catch(swallow('pin clear failed'));
  if (getItem(ACTIVE_KEY) === id) removeItem(ACTIVE_KEY);
  return { result: 'ok' };
}

/** For tests. */
export function resetProfilesForTests(): void {
  starting = null;
  saving = Promise.resolve();
  checking = Promise.resolve();
  profilesStore.set({
    ready: false,
    list: emptyList,
    options: {},
    askOnLaunch: true,
    picking: false,
  });
  kidSafeStore.set(false);
}
