import { afterEach, describe, expect, it, vi } from 'vitest';

import { ACCESS_RETRY_MS, editAccessStore } from './edit-access';
import { setHubForTests } from './hub';
import { signInFake } from '../test/fakes';
import { fakeHub } from '../test/hub';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setHubForTests(null);
});

function answering(...statuses: number[]) {
  const fetch = vi.fn(async () => new Response('{}', { status: statuses.shift() ?? 500 }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('edit access (F19)', () => {
  it('shows Edit info only after the hub says yes, and hides it again on sign-out', async () => {
    signInFake();
    const fetch = answering(200);
    setHubForTests(fakeHub().client);
    await vi.waitFor(() => expect(editAccessStore.get()).toBe(true));
    expect(fetch).toHaveBeenCalledWith(
      'http://hub.test/edit/access',
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: expect.stringMatching(/^Bearer /) }),
      }),
    );
    setHubForTests(null);
    expect(editAccessStore.get()).toBe(false);
  });

  it('a member’s 403 stands; no clear answer is asked again later', async () => {
    vi.useFakeTimers();
    signInFake();
    const fetch = answering(429, 200);
    setHubForTests(fakeHub().client);
    await vi.advanceTimersByTimeAsync(0);
    expect(editAccessStore.get()).toBe(false);
    await vi.advanceTimersByTimeAsync(ACCESS_RETRY_MS);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(editAccessStore.get()).toBe(true);

    setHubForTests(null);
    const member = answering(403);
    setHubForTests(fakeHub().client);
    await vi.advanceTimersByTimeAsync(ACCESS_RETRY_MS * 2);
    expect(member).toHaveBeenCalledTimes(1);
    expect(editAccessStore.get()).toBe(false);
  });
});
