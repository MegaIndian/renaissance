/**
 * Whether this profile may edit tags (F19): the hub answers `/edit/access` for an admin and refuses
 * a member (403), so "Edit info" shows only for admins. Asked once per hub and token, and again
 * after a while when the hub gave no clear answer; until a yes the entry stays hidden. The editor
 * itself is a lazy chunk.
 */
import { createStore } from '@renaissance/core';

import { hubStore } from './hub';
import { sessionStore } from './session';
import { useStoreValue } from './useStore';

export const editAccessStore = createStore<boolean>(false);

let asked: string | null = null;

/** How long before a check that got no clear answer (no hub, a 429, a 5xx) is asked again. */
export const ACCESS_RETRY_MS = 30_000;

async function ask(url: string, token: string, key: string): Promise<void> {
  let status = 0;
  try {
    const res = await fetch(`${url}/edit/access`, {
      headers: { accept: 'application/json', authorization: `Bearer ${token}` },
    });
    status = res.status;
  } catch {
    /* no answer: asked again below */
  }
  if (asked !== key) return;
  // A yes, or a member's 403 (or a refused token): the answer stands until the hub or token changes.
  if (status === 200 || status === 401 || status === 403) {
    editAccessStore.set(status === 200);
    return;
  }
  setTimeout(() => {
    if (asked === key) void ask(url, token, key);
  }, ACCESS_RETRY_MS);
}

function follow(): void {
  const { client, status } = hubStore.get();
  const token = sessionStore.get().session?.token;
  const key = client && token && status === 'ready' ? `${client.url}|${token}` : null;
  if (key === asked) return;
  asked = key;
  editAccessStore.set(false);
  if (key && client && token) void ask(client.url, token, key);
}
// The hub may be ready before this module loads (it comes with the first screen that shows a
// menu): check now, then on every change of hub or session.
hubStore.subscribe(follow);
sessionStore.subscribe(follow);
follow();

export function useCanEdit(): boolean {
  return useStoreValue(editAccessStore);
}

/** Tests: set the answer without a hub. */
export function setEditAccessForTests(admin: boolean): void {
  asked = 'test';
  editAccessStore.set(admin);
}
