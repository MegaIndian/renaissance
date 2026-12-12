import * as Q from '@renaissance/core';
import type { Session, Track } from '@renaissance/core';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

import { kidSafeStore, visibleSongs } from './kid-safe';
import { getItem, resetKvForTests, setItem } from './kv';
import { getPlayer, loadQueue, resetPlayerForTests, saveQueue } from './player';
import {
  activeId,
  noteInstall,
  removePin,
  wipeIfReinstalled,
  profileId,
  profilesSaved,
  profilesStore,
  removeProfile,
  resetProfilesForTests,
  setAskOnLaunch,
  setHideExplicit,
  setPin,
  signInProfile,
  signOutProfile,
  startProfiles,
  switchProfile,
} from './profiles';
import { recentSearchesStore, rememberRecent } from './recent';
import { sessionStore, sessions } from './session';
import { settingsStore, updateSettings } from './settings';
import { keychainVault } from './vault';

const keychain = (SecureStore as unknown as { __store: Map<string, string> }).__store;

const server = { id: 'h:8096', kind: 'jellyfin' as const, name: 'h', url: 'http://h:8096' };
const parent: Session = { server, userId: 'u-parent', userName: 'Sahil', token: 'tok-parent' };
const KID = { id: 'u-kid', name: 'Kid', token: 'tok-kid' };
const kidId = `${server.id}:${KID.id}`;
const parentId = `${server.id}:${parent.userId}`;

const track = (id: string, rating?: string): Track => ({
  id,
  title: id,
  artistIds: [],
  artistName: '',
  duration: 60,
  isFavorite: false,
  playCount: 0,
  genres: [],
  ...(rating ? { rating } : {}),
});

/** A Jellyfin that knows two users; `revoked` tokens answer 401. */
const revoked = new Set<string>();
const loggedOut: string[] = [];
const jellyfin = async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '');
  const token = /Token="([^"]+)"/.exec(auth)?.[1];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  if (url.pathname === '/Users/AuthenticateByName') {
    const body = JSON.parse(String(init?.body)) as { Username: string; Pw: string };
    if (body.Username === KID.name && body.Pw === 'kidpw')
      return json({ User: { Id: KID.id, Name: KID.name }, AccessToken: KID.token });
    return json({}, 401);
  }
  if (token && revoked.has(token)) return json({}, 401);
  if (url.pathname === '/Users/Me') {
    return token === KID.token
      ? json({ Id: KID.id, Name: KID.name })
      : json({ Id: parent.userId, Name: parent.userName });
  }
  if (url.pathname === '/Sessions/Logout') {
    if (token) loggedOut.push(token);
    return new Response(null, { status: 204 });
  }
  return json({ Items: [], TotalRecordCount: 0 });
};
const fetchMock = jest.fn(jellyfin);

/** Everything in the app's ordinary storage, as one string, to look for secrets in. */
async function plainStorage(): Promise<string> {
  const keys = await AsyncStorage.getAllKeys();
  const pairs = await AsyncStorage.multiGet(keys);
  return JSON.stringify(pairs);
}

async function launchSignedInAsParent(): Promise<void> {
  await keychainVault.save(parent);
  await sessions.restore();
  await startProfiles();
}

async function addKid(): Promise<void> {
  await signInProfile(server, { userName: KID.name, password: 'kidpw' });
  await profilesSaved();
}

beforeAll(() => {
  global.fetch = fetchMock as unknown as typeof fetch;
});

beforeEach(async () => {
  keychain.clear();
  await AsyncStorage.clear();
  resetKvForTests();
  revoked.clear();
  loggedOut.length = 0;
  fetchMock.mockImplementation(jellyfin);
  resetPlayerForTests();
  sessions.reset();
  resetProfilesForTests();
  jest.spyOn(Date, 'now').mockRestore();
});

describe('the profile list', () => {
  it('makes the phone’s one account the first profile, with its settings and searches', async () => {
    setItem('renaissance.settings', JSON.stringify({ theme: 'light' }));
    setItem('renaissance.recentSearches', JSON.stringify(['raga']));
    await launchSignedInAsParent();
    await profilesSaved();
    const { list, picking } = profilesStore.get();
    expect(list.accounts.map((a) => a.userName)).toEqual(['Sahil']);
    expect(list.active).toBe(parentId);
    expect(picking).toBe(false);
    expect(getItem(`renaissance.settings.profile.${parentId}`)).toContain('light');
    expect(getItem(`renaissance.recentSearches.profile.${parentId}`)).toContain('raga');
    expect(settingsStore.get().theme).toBe('light');
    // The tokens are in the Keychain, never in the app's ordinary storage.
    expect(keychain.get('renaissance.profiles')).toContain('tok-parent');
    expect(await plainStorage()).not.toContain('tok-parent');
  });

  it('adds a profile by signing in as another user, without signing the first out', async () => {
    await launchSignedInAsParent();
    await addKid();
    const { list } = profilesStore.get();
    expect(list.accounts.map((a) => a.userName)).toEqual(['Sahil', 'Kid']);
    expect(list.accounts.every((a) => a.token)).toBe(true);
    expect(activeId()).toBe(kidId);
    expect(loggedOut).toEqual([]);
    expect(await plainStorage()).not.toContain('tok-kid');
  });
});

describe('switching', () => {
  it('keeps each profile’s queue, settings and searches apart, and pauses the one before', async () => {
    await launchSignedInAsParent();
    updateSettings({ theme: 'light' });
    rememberRecent('bhajan');
    const songs = [track('a'), track('b')];
    getPlayer().restore(Q.replace(Q.emptyQueue, songs, 1), 30);
    saveQueue(parent.userId, getPlayer().snapshot.queue, 30);

    await addKid();
    expect(getPlayer().snapshot.queue.items).toEqual([]);
    expect(settingsStore.get().theme).toBe('system');
    expect(recentSearchesStore.get()).toEqual([]);
    rememberRecent('cartoon');
    updateSettings({ theme: 'dark' });
    const byId = new Map(songs.map((s) => [s.id, s]));
    // The parent's queue was kept where it was; the kid has none.
    expect(loadQueue(parent.userId, (id) => byId.get(id))?.queue.index).toBe(1);
    expect(loadQueue(KID.id, (id) => byId.get(id))).toBeNull();

    expect(await switchProfile(parentId)).toEqual({ result: 'ok', from: kidId });
    expect(sessionStore.get().session?.token).toBe('tok-parent');
    expect(settingsStore.get().theme).toBe('light');
    expect(recentSearchesStore.get()).toEqual(['bhajan']);
    expect(loadQueue(parent.userId, (id) => byId.get(id))?.position).toBe(30);
    expect(loggedOut).toEqual([]);
  });

  it('a profile whose token was ended meanwhile is signed out and asks for its password', async () => {
    await launchSignedInAsParent();
    await addKid();
    await switchProfile(parentId);
    revoked.add('tok-kid');
    const result = await switchProfile(kidId);
    expect(result.result).toBe('expired');
    await profilesSaved();
    const kid = profilesStore.get().list.accounts.find((a) => a.userName === 'Kid');
    expect(kid?.token).toBeUndefined();
    expect(await switchProfile(kidId)).toMatchObject({ result: 'signedOut' });
  });
});

describe('the PIN', () => {
  it('guards switching to a profile, kept hashed in the Keychain, with a lockout', async () => {
    await launchSignedInAsParent();
    await addKid();
    await switchProfile(parentId);
    await setPin(parentId, '4321');
    expect(profilesStore.get().options[parentId]?.pin).toBe(true);
    const stored = [...keychain.entries()].find(([k]) => k.startsWith('renaissance.pin.'));
    expect(stored?.[1]).not.toContain('4321');
    expect(await plainStorage()).not.toContain('4321');
    await expect(setPin(kidId, '1111')).rejects.toThrow();

    await switchProfile(kidId);
    expect(await switchProfile(parentId)).toEqual({ result: 'pin', id: parentId, name: 'Sahil' });
    for (let left = 4; left >= 1; left -= 1)
      expect(await switchProfile(parentId, '0000')).toEqual({ result: 'wrong', triesLeft: left });
    expect(await switchProfile(parentId, '0000')).toMatchObject({ result: 'locked' });
    // Locked: even the right PIN waits, and the count survives a restart (it is in the Keychain).
    resetProfilesForTests();
    await startProfiles();
    expect(await switchProfile(parentId, '4321')).toMatchObject({ result: 'locked' });
    expect(activeId()).toBe(kidId);

    const later = Date.now() + 31_000;
    jest.spyOn(Date, 'now').mockReturnValue(later);
    expect(await switchProfile(parentId, '4321')).toEqual({ result: 'ok', from: kidId });
    expect(activeId()).toBe(parentId);
  });
});

describe('kid-safe', () => {
  it('hides explicit songs for the kid only; turning it off needs a parent’s PIN', async () => {
    await launchSignedInAsParent();
    await addKid();
    expect(await setHideExplicit(kidId, true)).toEqual({ result: 'ok' });
    expect(kidSafeStore.get()).toBe(true);
    const songs = [track('clean', 'PG'), track('rude', 'Explicit')];
    expect(visibleSongs(songs).map((s) => s.id)).toEqual(['clean']);

    await switchProfile(parentId);
    expect(kidSafeStore.get()).toBe(false);
    expect(visibleSongs(songs)).toHaveLength(2);
    await setPin(parentId, '4321');
    await switchProfile(kidId);
    expect(kidSafeStore.get()).toBe(true);

    expect(await setHideExplicit(kidId, false)).toEqual({
      result: 'pin',
      id: parentId,
      name: 'Sahil',
    });
    expect(await setHideExplicit(kidId, false, '9999')).toMatchObject({ result: 'wrong' });
    expect(kidSafeStore.get()).toBe(true);
    expect(await setHideExplicit(kidId, false, '4321')).toEqual({ result: 'ok' });
    expect(kidSafeStore.get()).toBe(false);
  });
});

describe('who is listening', () => {
  it('asks at launch with two signed-in profiles, unless turned off', async () => {
    await launchSignedInAsParent();
    await addKid();
    await profilesSaved();
    resetProfilesForTests();
    sessions.reset();
    await sessions.restore();
    await startProfiles();
    expect(profilesStore.get().picking).toBe(true);
    setAskOnLaunch(false);
    resetProfilesForTests();
    await startProfiles();
    expect(profilesStore.get().picking).toBe(false);
  });
});

describe('sign out and remove', () => {
  it('signs another profile out (its PIN first), ends its token, and removes it', async () => {
    await launchSignedInAsParent();
    await addKid();
    await setPin(kidId, '1357');
    await switchProfile(parentId);
    expect(await signOutProfile(kidId)).toMatchObject({ result: 'pin', name: 'Kid' });
    expect(await signOutProfile(kidId, '1357')).toMatchObject({ result: 'ok' });
    await profilesSaved();
    await new Promise((r) => setTimeout(r, 0));
    expect(loggedOut).toEqual(['tok-kid']);
    expect(keychain.get('renaissance.profiles')).not.toContain('tok-kid');
    expect(profilesStore.get().list.accounts).toHaveLength(2);
    expect(await removeProfile(kidId, '1357')).toEqual({ result: 'ok' });
    await profilesSaved();
    expect(profilesStore.get().list.accounts.map((a) => a.userName)).toEqual(['Sahil']);
    expect([...keychain.keys()].some((k) => k.startsWith('renaissance.pin.'))).toBe(false);
  });

  it('signing the active profile out leaves the others and asks who is listening', async () => {
    await launchSignedInAsParent();
    await addKid();
    expect(await signOutProfile(kidId)).toMatchObject({ result: 'ok' });
    expect(sessionStore.get().status).toBe('signedOut');
    expect(profilesStore.get().picking).toBe(true);
    expect(loggedOut).toEqual(['tok-kid']);
    expect(profileId(profilesStore.get().list.accounts[0]!)).toBe(parentId);
    expect(await switchProfile(parentId)).toMatchObject({ result: 'ok' });
  });
});

describe('guards a child cannot get round', () => {
  it('keeps the PIN and kid-safe in the Keychain, not in the app storage', async () => {
    await launchSignedInAsParent();
    await addKid();
    await setHideExplicit(kidId, true);
    await profilesSaved();
    expect(keychain.get('renaissance.profileOptions')).toContain('"hideExplicit":true');
    expect(await plainStorage()).not.toContain('hideExplicit');
  });

  it('a reinstall (no app storage, Keychain still full) starts signed out with nothing left', async () => {
    await launchSignedInAsParent();
    await addKid();
    await setPin(kidId, '1357');
    await profilesSaved();
    resetKvForTests();
    await AsyncStorage.clear();
    resetProfilesForTests();
    sessions.reset();
    noteInstall(true);
    await wipeIfReinstalled();
    await sessions.restore();
    await startProfiles();
    expect(sessionStore.get().status).toBe('signedOut');
    expect([...keychain.keys()].filter((k) => k.startsWith('renaissance.'))).toEqual([]);
  });

  it('storage that cannot be read at launch is not taken for a fresh install', async () => {
    await launchSignedInAsParent();
    await profilesSaved();
    resetKvForTests();
    noteInstall(false);
    await wipeIfReinstalled();
    expect(keychain.get('renaissance.profiles')).toContain('tok-parent');
  });

  it('signing in again as the person listening keeps their queue', async () => {
    await launchSignedInAsParent();
    getPlayer().restore(Q.replace(Q.emptyQueue, [track('a'), track('b')], 1), 30);
    fetchMock.mockImplementation(async (input, init) =>
      String(input).endsWith('/Users/AuthenticateByName')
        ? new Response(
            JSON.stringify({ User: { Id: parent.userId, Name: 'Sahil' }, AccessToken: 'tok-new' }),
            { headers: { 'Content-Type': 'application/json' } },
          )
        : jellyfin(input, init),
    );
    await signInProfile(server, { userName: 'Sahil', password: 'pw' });
    expect(getPlayer().snapshot.queue.items.map((t) => t.id)).toEqual(['a', 'b']);
    await new Promise((r) => setTimeout(r, 0));
    expect(loggedOut).toEqual(['tok-parent']);
  });

  it('making the parent kid-safe from the kid’s profile needs the parent’s PIN', async () => {
    await launchSignedInAsParent();
    await addKid();
    await switchProfile(parentId);
    await setPin(parentId, '4321');
    await switchProfile(kidId);
    await setHideExplicit(kidId, true);
    expect(await setHideExplicit(parentId, true)).toMatchObject({ result: 'pin', name: 'Sahil' });
    expect(profilesStore.get().options[parentId]?.hideExplicit).toBe(false);
  });

  it('removing a kid-safe profile needs a parent’s PIN, even from that profile', async () => {
    await launchSignedInAsParent();
    await addKid();
    await switchProfile(parentId);
    await setPin(parentId, '4321');
    await switchProfile(kidId);
    await setHideExplicit(kidId, true);
    expect(await removeProfile(kidId)).toMatchObject({ result: 'pin', name: 'Sahil' });
    expect(await removeProfile(kidId, '0000')).toMatchObject({ result: 'wrong' });
    expect(profilesStore.get().list.accounts).toHaveLength(2);
  });

  it('changing a PIN needs the current one', async () => {
    await launchSignedInAsParent();
    await setPin(parentId, '4321');
    expect(await setPin(parentId, '1111')).toMatchObject({ result: 'pin' });
    expect(await setPin(parentId, '1111', '9999')).toMatchObject({ result: 'wrong' });
    expect(await setPin(parentId, '1111', '4321')).toEqual({ result: 'ok' });
    expect(await removePin(parentId, '4321')).toMatchObject({ result: 'wrong' });
    expect(await removePin(parentId, '1111')).toEqual({ result: 'ok' });
  });

  it('opening on a profile with a PIN locks the picker until that PIN or another profile', async () => {
    await launchSignedInAsParent();
    await addKid();
    await switchProfile(parentId);
    await setPin(parentId, '4321');
    await profilesSaved();
    resetProfilesForTests();
    setAskOnLaunch(false);
    await startProfiles();
    expect(profilesStore.get()).toMatchObject({ picking: true, locked: true });
    expect(await switchProfile(parentId)).toMatchObject({ result: 'pin' });
    expect(await switchProfile(parentId, '4321')).toMatchObject({ result: 'ok' });
    expect(profilesStore.get()).toMatchObject({ picking: false, locked: false });
  });

  it('measures a lock by the server’s clock when it answers, not the phone’s', async () => {
    await launchSignedInAsParent();
    await addKid();
    await setPin(kidId, '1357');
    await switchProfile(parentId);
    for (let i = 0; i < 5; i += 1) await switchProfile(kidId, '0000');
    const serverNow = Date.now();
    fetchMock.mockImplementation(async (input) =>
      String(input).endsWith('/System/Info/Public')
        ? new Response('{}', { headers: { Date: new Date(serverNow).toUTCString() } })
        : new Response('{}', { status: 404 }),
    );
    jest.spyOn(Date, 'now').mockReturnValue(serverNow + 60 * 60_000);
    expect(await switchProfile(kidId, '1357')).toMatchObject({ result: 'locked' });
  });
});
