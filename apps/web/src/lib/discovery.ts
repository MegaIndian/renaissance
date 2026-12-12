/**
 * The sign-in screen's side of finding a server (F4, ADR 0016): core's probe and candidate list,
 * given this browser's fetch, the page's address, the saved accounts and the hub. In the sign-in
 * chunk only; nothing here loads with the shell.
 */
import {
  ADDRESS_TIMEOUT_MS,
  discoveryCandidates,
  findServers,
  hubJellyfinAddress,
  probeServer,
} from '@renaissance/core/discovery';
import type { FindResult, ProbeResult } from '@renaissance/core/discovery';
import type { Server } from '@renaissance/core';

import { accountsStore } from './accounts';
import { hubUrl } from './hub';

/** Looked up at call time, so a test's stubbed fetch is the one used. */
const browserFetch: typeof fetch = (input, init) => fetch(input, init);

function pageProtocol(): string | undefined {
  return typeof location === 'undefined' ? undefined : location.protocol;
}

/**
 * One typed address. `expected`: the person typed its scheme, so a refused https on a private name
 * is read as an untrusted certificate.
 */
export function probeAddress(server: Server, expected: boolean): Promise<ProbeResult> {
  const protocol = pageProtocol();
  return probeServer(server, {
    fetch: browserFetch,
    timeoutMs: ADDRESS_TIMEOUT_MS,
    expected,
    ...(protocol ? { pageProtocol: protocol } : {}),
  });
}

/** "Find my server": saved accounts, the last address typed, the hub's Jellyfin, the page's host. */
export function findMyServer(lastServer: string): Promise<FindResult> {
  const saved = accountsStore.get().accounts.map((a) => a.server.url);
  if (lastServer) saved.push(lastServer);
  const protocol = pageProtocol();
  return findServers({
    candidates: discoveryCandidates({
      pageUrl: typeof location === 'undefined' ? null : location.href,
      saved,
    }),
    hub: (signal) => hubJellyfinAddress(hubUrl(), { fetch: browserFetch, signal }),
    fetch: browserFetch,
    ...(protocol ? { pageProtocol: protocol } : {}),
  });
}
