/**
 * Whether this profile may edit tags (F19): the hub answers `/edit/access` for an admin and refuses
 * a member (403), so "Edit info" shows only for admins. Asked once per hub and token; anything but
 * a yes (a member, no hub, no answer) keeps the entry hidden. The editor itself is a lazy chunk.
 */
import { createStore } from '@renaissance/core';

import { hubStore } from './hub';
import { sessionStore } from './session';
import { useStoreValue } from './useStore';

export const editAccessStore = createStore<boolean>(false);

let asked: string | null = null;

async function ask(url: string, token: string, key: string): Promise<void> {
  try {
    const res = await fetch(`${url}/edit/access`, {
      headers: { accept: 'application/json', authorization: `Bearer ${token}` },
    });
    if (asked === key) editAccessStore.set(res.ok);
  } catch {
    // No answer: asked again when the hub comes back.
    if (asked === key) asked = null;
  }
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
hubStore.subscribe(follow);

export function useCanEdit(): boolean {
  return useStoreValue(editAccessStore);
}

/** Tests: set the answer without a hub. */
export function setEditAccessForTests(admin: boolean): void {
  asked = 'test';
  editAccessStore.set(admin);
}
