/**
 * Family profiles on one phone (F73, ADR 0041). A profile is a saved account (`accounts.ts`: one
 * Jellyfin user on the household's server, with its own token, library cache, queue and settings);
 * this adds what a shared phone needs on top: an optional 4-digit PIN to switch to a profile, with a
 * lockout after wrong tries; a kid-safe switch that hides songs with an adult parental rating; and
 * the rule for the "Who's listening?" picker at launch.
 *
 * Framework-free: the app keeps the PIN record in the platform keychain and passes its own SHA-256
 * (`Digest`), so nothing here touches a native module.
 */
import { z } from 'zod';

import type { AccountList, SavedAccount } from './accounts';

/** What a profile keeps besides its account entry. Nothing secret: the PIN is in the keychain. */
export const ProfileOptions = z.object({
  /** A PIN guards switching to this profile; the record itself lives in the keychain. */
  pin: z.boolean().default(false),
  /** Hide songs whose parental rating is for adults (`isExplicit`). */
  hideExplicit: z.boolean().default(false),
  /**
   * Kid-safe was turned on while another profile was active: read the library again in full the
   * next time this one is (songs cached before ratings were read carry none).
   */
  refresh: z.boolean().default(false),
});
export type ProfileOptions = z.infer<typeof ProfileOptions>;

export const defaultProfileOptions: ProfileOptions = ProfileOptions.parse({});

/** Stored options, read tolerantly: anything that does not parse is the defaults. */
export function parseProfileOptions(raw: unknown): ProfileOptions {
  const parsed = ProfileOptions.safeParse(raw ?? {});
  return parsed.success ? parsed.data : defaultProfileOptions;
}

/** Every profile's options, by profile id; a damaged entry is the defaults, the others survive. */
export function parseOptionsRecord(raw: unknown): Record<string, ProfileOptions> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).map(([id, value]) => [
      id,
      parseProfileOptions(value),
    ]),
  );
}

export const PIN_LENGTH = 4;

/** Exactly four digits (ASCII). */
export function isValidPin(pin: string): boolean {
  return /^[0-9]{4}$/.test(pin);
}

/** A SHA-256 of the text, as lower-case hex. The app passes the platform's. */
export type Digest = (text: string) => Promise<string>;

/**
 * The stored PIN: a salted hash and the count of wrong tries since the last right one. Kept whole in
 * the keychain, so the count cannot be reset by clearing the app's ordinary storage.
 */
export const PinRecord = z.object({
  version: z.literal(1),
  salt: z.string().min(8),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  failures: z.number().int().nonnegative().default(0),
  /** ms since epoch; 0 when not locked. */
  lockedUntil: z.number().int().nonnegative().default(0),
});
export type PinRecord = z.infer<typeof PinRecord>;

export function parsePinRecord(raw: unknown): PinRecord | null {
  const parsed = PinRecord.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function pinText(salt: string, pin: string): string {
  return `renaissance-pin:v1:${salt}:${pin}`;
}

/** A new record for a PIN; throws on anything but four digits. */
export async function createPinRecord(
  pin: string,
  salt: string,
  digest: Digest,
): Promise<PinRecord> {
  if (!isValidPin(pin)) throw new Error('a PIN is four digits');
  const hash = (await digest(pinText(salt, pin))).toLowerCase();
  return PinRecord.parse({ version: 1, salt, hash, failures: 0, lockedUntil: 0 });
}

/** Compare two strings of the same length without stopping at the first difference. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Wrong tries allowed before the first lock. */
export const PIN_FREE_TRIES = 5;
/** The first lock; each wrong try after it doubles the wait, up to `PIN_MAX_LOCK_MS`. */
export const PIN_FIRST_LOCK_MS = 30_000;
export const PIN_MAX_LOCK_MS = 15 * 60_000;

/** How long the lock after this many wrong tries lasts (0 while tries are left). */
export function lockDuration(failures: number): number {
  if (failures < PIN_FREE_TRIES) return 0;
  const doublings = Math.min(failures - PIN_FREE_TRIES, 10);
  return Math.min(PIN_FIRST_LOCK_MS * 2 ** doublings, PIN_MAX_LOCK_MS);
}

export type PinCheck =
  | { result: 'ok'; record: PinRecord }
  | { result: 'wrong'; record: PinRecord; triesLeft: number }
  | { result: 'locked'; record: PinRecord; retryInMs: number };

/** Whether the record is locked now, and for how much longer. */
export function pinLock(record: PinRecord, now: number): { locked: boolean; retryInMs: number } {
  const retryInMs = Math.max(0, record.lockedUntil - now);
  return { locked: retryInMs > 0, retryInMs };
}

/**
 * Check a typed PIN. While locked, nothing is compared. A right PIN clears the count; a wrong one
 * adds to it and, from the fifth, locks for 30 s, then 1 min, 2 min, ... up to 15 min. The caller
 * stores the returned record whatever the result.
 */
export async function checkPin(
  record: PinRecord,
  pin: string,
  now: number,
  digest: Digest,
): Promise<PinCheck> {
  const lock = pinLock(record, now);
  if (lock.locked) return { result: 'locked', record, retryInMs: lock.retryInMs };
  const typed = isValidPin(pin) ? (await digest(pinText(record.salt, pin))).toLowerCase() : '';
  if (typed && sameText(typed, record.hash)) {
    return { result: 'ok', record: { ...record, failures: 0, lockedUntil: 0 } };
  }
  const failures = record.failures + 1;
  const wait = lockDuration(failures);
  const next: PinRecord = { ...record, failures, lockedUntil: wait ? now + wait : 0 };
  if (wait) return { result: 'locked', record: next, retryInMs: wait };
  return { result: 'wrong', record: next, triesLeft: PIN_FREE_TRIES - failures };
}

/**
 * The picker at launch ("Who's listening?") shows when the device setting allows it and more than
 * one profile can be switched to without a password.
 */
export function shouldAskWhoIsListening(list: AccountList, askOnLaunch: boolean): boolean {
  return askOnLaunch && list.accounts.filter((a) => a.token).length > 1;
}

/**
 * The profiles in the order the picker and Settings show them: the order they were added, so each
 * person's place stays put (the account switcher orders by last use instead).
 */
export function profilesInOrder(list: AccountList): SavedAccount[] {
  return [...list.accounts];
}

/** The first letter of a name for its round mark, upper case; `?` for an empty name. */
export function profileInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toLocaleUpperCase() : '?';
}

/**
 * Parental ratings that mean "for adults": the "Explicit" (or "E") mark music services use, and
 * the adult end of the film and TV scales Jellyfin uses for parental control. A country prefix
 * ("DE-18", "GB-18") is ignored.
 */
const ADULT_RATINGS = new Set([
  'explicit',
  'e',
  'parental advisory',
  'r',
  'nc-17',
  'x',
  'xxx',
  'tv-ma',
  'ma',
  'ma15+',
  'r18',
  'r18+',
  '18',
  '18+',
  'fsk-18',
  'fsk 18',
  'adult',
  'aol',
]);

export function isExplicit(item: { rating?: string | undefined }): boolean {
  const raw = item.rating?.trim().toLowerCase();
  if (!raw) return false;
  const bare = raw.replace(/^[a-z]{2}-(?=.)/, '');
  return ADULT_RATINGS.has(raw) || ADULT_RATINGS.has(bare);
}

/** The items a profile may see: all of them, or (kid-safe) those without an adult rating. */
export function kidSafe<T extends { rating?: string | undefined }>(
  items: readonly T[],
  hideExplicit: boolean,
): readonly T[] {
  if (!hideExplicit || !items.some(isExplicit)) return items;
  return items.filter((item) => !isExplicit(item));
}
