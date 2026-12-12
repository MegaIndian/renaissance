/**
 * Where the Jellyfin token lives on a phone (F5, ADR 0008): the platform keychain through
 * expo-secure-store (the iOS Keychain; the Android Keystore encrypts the value). Readable after the
 * first unlock so a stream that resumes behind the lock screen still has it, and never synced to
 * another device. The session is validated on the way back in; anything unreadable is cleared.
 */
import { Server } from '@renaissance/core';
import type { Session, SessionVault } from '@renaissance/core';
import type { AccountList } from '@renaissance/core/accounts';
import { parseOptionsRecord, parsePinRecord } from '@renaissance/core/profiles';
import type { PinRecord, ProfileOptions } from '@renaissance/core/profiles';
import * as SecureStore from 'expo-secure-store';
import { z } from 'zod';

const KEY = 'renaissance.session';

/** `keychain`: in the platform keychain. `none`: the keychain refused; the session lasts the run. */
export type VaultMode = 'keychain' | 'none';

const options: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

const StoredSession = z.object({
  server: Server,
  userId: z.string().min(1),
  userName: z.string().min(1),
  token: z.string().min(1),
});

export const keychainVault: SessionVault<VaultMode> = {
  async load() {
    const raw = await SecureStore.getItemAsync(KEY, options);
    if (!raw) return null;
    try {
      const parsed = StoredSession.safeParse(JSON.parse(raw));
      if (parsed.success) return { session: parsed.data as Session, mode: 'keychain' };
    } catch {
      /* garbage: cleared below */
    }
    await SecureStore.deleteItemAsync(KEY, options);
    return null;
  },
  async save(session) {
    await SecureStore.setItemAsync(KEY, JSON.stringify(StoredSession.parse(session)), options);
    return 'keychain';
  },
  async clear() {
    await SecureStore.deleteItemAsync(KEY, options);
  },
};

/**
 * The family profiles on this phone (F73, ADR 0041): core's account list (`accounts.ts`), tokens
 * included, as one Keychain item, so a token is never in the app's ordinary storage. The session
 * item above stays the active profile, so startup reads one item exactly as before.
 */
const PROFILES_KEY = 'renaissance.profiles';

export const profilesVault = {
  async load(): Promise<unknown> {
    const raw = await SecureStore.getItemAsync(PROFILES_KEY, options);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return {};
    }
  },
  async save(list: AccountList): Promise<void> {
    await SecureStore.setItemAsync(PROFILES_KEY, JSON.stringify(list), options);
  },
  async clear(): Promise<void> {
    await SecureStore.deleteItemAsync(PROFILES_KEY, options);
  },
};

/**
 * Each profile's options (PIN set, kid-safe), in the Keychain beside the list: they guard the
 * profiles, so they must not be lost (or reset) on their own while the tokens stay.
 */
const OPTIONS_KEY = 'renaissance.profileOptions';

export const optionsVault = {
  async load(): Promise<Record<string, ProfileOptions>> {
    const raw = await SecureStore.getItemAsync(OPTIONS_KEY, options);
    if (!raw) return {};
    try {
      return parseOptionsRecord(JSON.parse(raw));
    } catch {
      return {};
    }
  },
  async save(record: Record<string, ProfileOptions>): Promise<void> {
    await SecureStore.setItemAsync(OPTIONS_KEY, JSON.stringify(record), options);
  },
  async clear(): Promise<void> {
    await SecureStore.deleteItemAsync(OPTIONS_KEY, options);
  },
};

/**
 * A profile's id (`host:port:userId`) as a Keychain key: Expo allows only letters, digits, `.`, `-`
 * and `_`, so every other character (and `_` itself) is written as `_` and its code in hex.
 */
export function keychainName(id: string): string {
  return id.replace(/[^A-Za-z0-9.-]/g, (c) => `_${c.charCodeAt(0).toString(16)}_`);
}

const pinKey = (id: string) => `renaissance.pin.${keychainName(id)}`;

/** A profile's PIN record (salted hash and wrong-try count, core's `PinRecord`), in the Keychain. */
export const pinVault = {
  async load(id: string): Promise<PinRecord | null> {
    const raw = await SecureStore.getItemAsync(pinKey(id), options);
    if (!raw) return null;
    try {
      return parsePinRecord(JSON.parse(raw));
    } catch {
      return null;
    }
  },
  async save(id: string, record: PinRecord): Promise<void> {
    await SecureStore.setItemAsync(pinKey(id), JSON.stringify(record), options);
  },
  async clear(id: string): Promise<void> {
    await SecureStore.deleteItemAsync(pinKey(id), options);
  },
};
