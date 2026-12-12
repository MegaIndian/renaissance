import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { upsertAccount, emptyAccountList, signOutAccount, accountId } from '../src/accounts';
import { toTrack } from '../src/adapters/jellyfin';
import {
  PIN_FIRST_LOCK_MS,
  PIN_FREE_TRIES,
  PIN_MAX_LOCK_MS,
  checkPin,
  createPinRecord,
  isExplicit,
  isValidPin,
  kidSafe,
  lockDuration,
  parsePinRecord,
  parseOptionsRecord,
  parseProfileOptions,
  pinLock,
  profileInitial,
  profilesInOrder,
  shouldAskWhoIsListening,
} from '../src/profiles';
import type { Session } from '../src/server-adapter';

const digest = (text: string) => Promise.resolve(createHash('sha256').update(text).digest('hex'));

const server = {
  id: 'music.home:8096',
  kind: 'jellyfin' as const,
  name: 'home',
  url: 'https://music.home:8096',
};
const parent: Session = { server, userId: 'u-parent', userName: 'Sahil', token: 'tok-parent' };
const kid: Session = { server, userId: 'u-kid', userName: 'Kid', token: 'tok-kid' };

describe('profile options', () => {
  it('defaults to no PIN and every song shown; damaged values are the defaults', () => {
    const none = { pin: false, hideExplicit: false, refresh: false };
    expect(parseProfileOptions(undefined)).toEqual(none);
    expect(parseProfileOptions({ hideExplicit: true })).toEqual({ ...none, hideExplicit: true });
    expect(parseProfileOptions({ pin: 'yes' })).toEqual(none);
    expect(parseOptionsRecord({ a: { pin: true }, b: 'junk' })).toEqual({
      a: { ...none, pin: true },
      b: none,
    });
    expect(parseOptionsRecord([1])).toEqual({});
  });
});

describe('the PIN', () => {
  it('is exactly four ASCII digits', () => {
    expect(isValidPin('0123')).toBe(true);
    expect(isValidPin('123')).toBe(false);
    expect(isValidPin('12345')).toBe(false);
    expect(isValidPin('12a4')).toBe(false);
    expect(isValidPin('١٢٣٤')).toBe(false);
  });

  it('is kept as a salted hash, never as itself', async () => {
    const record = await createPinRecord('2468', 'salt-salt-1', digest);
    expect(JSON.stringify(record)).not.toContain('2468');
    expect(record.hash).toMatch(/^[0-9a-f]{64}$/);
    const other = await createPinRecord('2468', 'salt-salt-2', digest);
    expect(other.hash).not.toBe(record.hash);
    await expect(createPinRecord('24', 'salt-salt-1', digest)).rejects.toThrow();
    expect(parsePinRecord(JSON.parse(JSON.stringify(record)))).toEqual(record);
    expect(parsePinRecord({ version: 1, salt: 'x', hash: 'nothex' })).toBeNull();
  });

  it('a right PIN passes and clears the wrong tries', async () => {
    const record = { ...(await createPinRecord('2468', 'salt-salt-1', digest)), failures: 3 };
    const check = await checkPin(record, '2468', 1000, digest);
    expect(check.result).toBe('ok');
    expect(check.record.failures).toBe(0);
  });

  it('locks after five wrong tries, then doubles the wait, up to 15 minutes', async () => {
    let record = await createPinRecord('2468', 'salt-salt-1', digest);
    let now = 1_000;
    for (let i = 1; i < PIN_FREE_TRIES; i += 1) {
      const check = await checkPin(record, '0000', now, digest);
      expect(check).toMatchObject({ result: 'wrong', triesLeft: PIN_FREE_TRIES - i });
      record = check.record;
    }
    const fifth = await checkPin(record, '0000', now, digest);
    expect(fifth).toMatchObject({ result: 'locked', retryInMs: PIN_FIRST_LOCK_MS });
    record = fifth.record;
    // While locked, even the right PIN is not compared.
    const during = await checkPin(record, '2468', now + 1000, digest);
    expect(during).toMatchObject({ result: 'locked', retryInMs: PIN_FIRST_LOCK_MS - 1000 });
    expect(pinLock(record, now + PIN_FIRST_LOCK_MS)).toEqual({ locked: false, retryInMs: 0 });
    now += PIN_FIRST_LOCK_MS;
    const sixth = await checkPin(record, '1111', now, digest);
    expect(sixth).toMatchObject({ result: 'locked', retryInMs: PIN_FIRST_LOCK_MS * 2 });
    now += PIN_FIRST_LOCK_MS * 2;
    const right = await checkPin(sixth.record, '2468', now, digest);
    expect(right).toMatchObject({ result: 'ok', record: { failures: 0, lockedUntil: 0 } });
    expect(lockDuration(4)).toBe(0);
    expect(lockDuration(40)).toBe(PIN_MAX_LOCK_MS);
  });

  it('a typed value that is not four digits counts as wrong', async () => {
    const record = await createPinRecord('2468', 'salt-salt-1', digest);
    expect(await checkPin(record, '', 0, digest)).toMatchObject({ result: 'wrong' });
  });
});

describe('who is listening', () => {
  it('asks at launch only with more than one signed-in profile and the setting on', () => {
    const one = upsertAccount(emptyAccountList, parent, 1);
    expect(shouldAskWhoIsListening(one, true)).toBe(false);
    const two = upsertAccount(one, kid, 2);
    expect(shouldAskWhoIsListening(two, true)).toBe(true);
    expect(shouldAskWhoIsListening(two, false)).toBe(false);
    expect(shouldAskWhoIsListening(signOutAccount(two, accountId(kid)), true)).toBe(false);
  });

  it('keeps the order profiles were added, whoever listened last', () => {
    const two = upsertAccount(upsertAccount(emptyAccountList, parent, 5), kid, 1);
    expect(profilesInOrder(two).map((a) => a.userName)).toEqual(['Sahil', 'Kid']);
    expect(profileInitial(' kid')).toBe('K');
    expect(profileInitial('')).toBe('?');
    expect(profileInitial('જય')).toBe('જ');
  });
});

describe('kid-safe', () => {
  it('reads the parental rating from Jellyfin, official first', () => {
    expect(toTrack({ Id: 'a', Name: 'A', OfficialRating: 'Explicit' } as never).rating).toBe(
      'Explicit',
    );
    expect(toTrack({ Id: 'b', Name: 'B', CustomRating: ' R ' } as never).rating).toBe('R');
    expect(toTrack({ Id: 'c', Name: 'C', OfficialRating: '' } as never).rating).toBeUndefined();
  });

  it('treats adult ratings as explicit, with or without a country prefix', () => {
    for (const rating of ['Explicit', 'R', 'NC-17', 'TV-MA', 'DE-18', 'FSK-18', '18+', 'XXX', 'AO'])
      expect(isExplicit({ rating })).toBe(true);
    for (const rating of ['PG', 'PG-13', 'G', 'E', 'TV-14', 'Clean', 'DE-12', undefined])
      expect(isExplicit({ rating })).toBe(false);
  });

  it('hides explicit songs only when the profile asks, keeping the same list otherwise', () => {
    const songs = [{ rating: 'Explicit' }, { rating: 'PG' }, {}];
    expect(kidSafe(songs, false)).toBe(songs);
    expect(kidSafe(songs, true)).toEqual([{ rating: 'PG' }, {}]);
    const clean = [{ rating: 'PG' }];
    expect(kidSafe(clean, true)).toBe(clean);
  });
});
