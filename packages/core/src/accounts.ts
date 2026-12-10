/**
 * Several servers and accounts on one device (F3, ADR 0015). The saved sessions are one list; each
 * entry is a server address, a user, the user's display name and, while signed in, the token. An
 * entry's id (`accountId`) is its namespace: the library cache, the settings kept per server
 * (streaming quality per network, F27, and the remembered volume) and the saved queue are all keyed
 * by it, so nothing of one entry shows under another.
 *
 * Framework-free: each app keeps the list where it keeps the one token today (web: the encrypted
 * vault, ADR 0008) and parses it on the way back in, so an old or damaged record never crashes.
 */
import { z } from 'zod';

import { Server } from './models';
import type { Session } from './server-adapter';
import { StreamingQuality, defaultSettings } from './settings';
import type { Settings } from './settings';

export const SavedAccount = z.object({
  server: Server,
  userId: z.string().min(1),
  userName: z.string().min(1),
  /**
   * Absent once the account signed out or the server revoked the token: the entry stays so signing
   * in again is the password and nothing else. Remove drops the entry.
   */
  token: z.string().min(1).optional(),
  /** When it was last the active entry (ms since epoch); the switcher lists the latest first. */
  lastUsed: z.number().int().nonnegative().default(0),
});
export type SavedAccount = z.infer<typeof SavedAccount>;

export const AccountList = z.object({
  version: z.literal(1),
  /** The id of the account in use, or null when the app is signed out. */
  active: z.string().nullable(),
  accounts: z.array(SavedAccount),
});
export type AccountList = z.infer<typeof AccountList>;

export const emptyAccountList: AccountList = { version: 1, active: null, accounts: [] };

/** The entry's namespace: the server's address (host and port) and the user's id on that server. */
export function accountId(account: { server: { id: string }; userId: string }): string {
  return `${account.server.id}:${account.userId}`;
}

/**
 * A stored list, read tolerantly: an entry that does not parse is dropped (the others survive), and
 * an `active` that names no signed-in entry becomes null. Anything else is the empty list.
 */
export function parseAccountList(raw: unknown): AccountList {
  if (!raw || typeof raw !== 'object') return emptyAccountList;
  const record = raw as { version?: unknown; active?: unknown; accounts?: unknown };
  if (record.version !== 1 || !Array.isArray(record.accounts)) return emptyAccountList;
  const accounts: SavedAccount[] = [];
  const seen = new Set<string>();
  for (const entry of record.accounts) {
    const parsed = SavedAccount.safeParse(entry);
    if (!parsed.success) continue;
    const id = accountId(parsed.data);
    if (seen.has(id)) continue;
    seen.add(id);
    accounts.push(parsed.data);
  }
  const active =
    typeof record.active === 'string' &&
    accounts.some((a) => accountId(a) === record.active && a.token)
      ? record.active
      : null;
  return { version: 1, active, accounts };
}

export function findAccount(list: AccountList, id: string | null): SavedAccount | undefined {
  return id === null ? undefined : list.accounts.find((a) => accountId(a) === id);
}

/** The session to sign in with for an entry, or null when it has no token (signed out). */
export function accountSession(account: SavedAccount): Session | null {
  if (!account.token) return null;
  return {
    server: account.server,
    userId: account.userId,
    userName: account.userName,
    token: account.token,
  };
}

/**
 * A sign-in adds an entry instead of replacing the one before: the same server and user updates its
 * entry (a new token, a renamed user) in place. Either way it becomes the active entry.
 */
export function upsertAccount(list: AccountList, session: Session, now: number): AccountList {
  const id = accountId(session);
  const entry: SavedAccount = {
    server: session.server,
    userId: session.userId,
    userName: session.userName,
    token: session.token,
    lastUsed: now,
  };
  const exists = list.accounts.some((a) => accountId(a) === id);
  return {
    version: 1,
    active: id,
    accounts: exists
      ? list.accounts.map((a) => (accountId(a) === id ? entry : a))
      : [...list.accounts, entry],
  };
}

/** Make a signed-in entry the active one. An unknown or signed-out entry leaves the list as it is. */
export function activateAccount(list: AccountList, id: string, now: number): AccountList {
  const account = findAccount(list, id);
  if (!account?.token) return list;
  return {
    version: 1,
    active: id,
    accounts: list.accounts.map((a) => (accountId(a) === id ? { ...a, lastUsed: now } : a)),
  };
}

/** The entry signed out (or its token was revoked): the token goes, the entry stays. */
export function signOutAccount(list: AccountList, id: string): AccountList {
  if (!findAccount(list, id)) return list;
  return {
    version: 1,
    active: list.active === id ? null : list.active,
    accounts: list.accounts.map((a) => {
      if (accountId(a) !== id) return a;
      const { token: _token, ...rest } = a;
      return rest;
    }),
  };
}

/** Forget the entry altogether. */
export function removeAccount(list: AccountList, id: string): AccountList {
  if (!findAccount(list, id)) return list;
  return {
    version: 1,
    active: list.active === id ? null : list.active,
    accounts: list.accounts.filter((a) => accountId(a) !== id),
  };
}

/** The entries in the order the switcher shows them: the active one, then the latest used first. */
export function orderedAccounts(list: AccountList): SavedAccount[] {
  return [...list.accounts].sort((a, b) => {
    const aActive = accountId(a) === list.active ? 1 : 0;
    const bActive = accountId(b) === list.active ? 1 : 0;
    return bActive - aActive || b.lastUsed - a.lastUsed;
  });
}

/**
 * The list made to agree with the session the app holds. On the first run after this change there
 * is no list, only the one session the app kept until now: it becomes the first entry, active, and
 * `migrated` is true so the caller can move that session's per-server settings under its namespace.
 * Later it repairs a list that missed a sign-in (another tab, a crash between two writes).
 */
export function reconcileAccounts(
  stored: unknown,
  active: Session | null,
  now: number,
): { list: AccountList; migrated: boolean } {
  const migrated = stored === null || stored === undefined;
  const list = parseAccountList(stored);
  // No session but an active entry: its session was lost while the app was closed (the server
  // revoked the token), so the entry is signed out and offered for sign-in, not as one tap.
  if (!active)
    return { list: list.active ? signOutAccount(list, list.active) : list, migrated: false };
  const id = accountId(active);
  const current = findAccount(list, id);
  if (current?.token === active.token && list.active === id) return { list, migrated: false };
  return { list: upsertAccount(list, active, now), migrated };
}

/**
 * What is kept per entry rather than per device: the streaming quality per network and the network
 * override (F27), which depend on where the server is, and the volume last set for it.
 */
export const AccountPrefs = z.object({
  wifiQuality: StreamingQuality.optional(),
  cellularQuality: StreamingQuality.optional(),
  network: z.enum(['auto', 'wifi', 'cellular']).optional(),
  volume: z.number().min(0).max(1).optional(),
});
export type AccountPrefs = z.infer<typeof AccountPrefs>;

/** The volume an entry with none saved starts at. */
export const DEFAULT_VOLUME = 1;

/**
 * A saved volume comes back at least this loud: a phone or narrow window has no volume slider, so a
 * muted level carried into one would leave songs silent with no way to raise them in the app.
 */
export const MIN_RESTORED_VOLUME = 0.05;

/** Stored prefs, field by field: a bad field is dropped and the others kept. */
export function parseAccountPrefs(raw: unknown): AccountPrefs {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const field = AccountPrefs.shape[key as keyof AccountPrefs];
    if (field && value !== undefined && field.safeParse(value).success) out[key] = value;
  }
  return AccountPrefs.parse(out);
}

/** The per-entry part of the settings and the volume, to keep under the entry's namespace. */
export function prefsFrom(settings: Settings, volume: number): AccountPrefs {
  return {
    wifiQuality: settings.wifiQuality,
    cellularQuality: settings.cellularQuality,
    network: settings.network,
    volume: Math.min(1, Math.max(0, volume)),
  };
}

/**
 * The settings and volume in force for an entry: its own where it has them, the defaults where it
 * does not (a new entry starts fresh rather than with the previous entry's choices). Mode, theme,
 * language and shuffle belong to the device and pass through untouched.
 */
export function applyAccountPrefs(
  settings: Settings,
  prefs: AccountPrefs,
): { settings: Settings; volume: number } {
  return {
    settings: {
      ...settings,
      wifiQuality: prefs.wifiQuality ?? defaultSettings.wifiQuality,
      cellularQuality: prefs.cellularQuality ?? defaultSettings.cellularQuality,
      network: prefs.network ?? defaultSettings.network,
    },
    volume: Math.max(prefs.volume ?? DEFAULT_VOLUME, MIN_RESTORED_VOLUME),
  };
}
