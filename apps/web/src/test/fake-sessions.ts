/**
 * A stand-in for Jellyfin's Sessions API with controllable apps that obey play commands (F57): the
 * unit tests answer `fetch` with it and the browser test (`e2e/remote-control.spec.ts`) answers
 * `page.route` with it. No real device is ever sent a command. Dependency-free on purpose.
 */
export interface FakeItem {
  Id: string;
  Name: string;
  Artists?: string[];
  RunTimeTicks?: number;
}

export interface FakeSessionCall {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: unknown;
}

const TICKS = 10_000_000;

export function fakeSessionsServer(items: FakeItem[], userId = 'u1') {
  const byId = new Map(items.map((i) => [i.Id, i]));
  const calls: FakeSessionCall[] = [];
  const sessions: Record<string, unknown>[] = [
    {
      Id: 's-tv',
      UserId: userId,
      DeviceId: 'd-tv',
      DeviceName: 'Living room TV',
      Client: 'Jellyfin Android TV',
      SupportsRemoteControl: true,
      PlayableMediaTypes: ['Audio', 'Video'],
      SupportedCommands: ['SetVolume', 'Mute'],
      PlayState: { PositionTicks: 0, IsPaused: true, VolumeLevel: 60, IsMuted: false },
    },
    {
      Id: 's-kodi',
      UserId: userId,
      DeviceId: 'd-kodi',
      DeviceName: 'Kodi box',
      Client: 'Kodi',
      SupportsRemoteControl: false,
      PlayableMediaTypes: ['Audio'],
    },
  ];
  const queues = new Map<string, { ids: string[]; at: number }>();

  function find(id: string) {
    return sessions.find((s) => s['Id'] === id);
  }

  function setItem(session: Record<string, unknown>, id: string | undefined, ticks = 0) {
    const item = id ? byId.get(id) : undefined;
    session['NowPlayingItem'] = item ? { ...item } : undefined;
    session['PlayState'] = {
      ...(session['PlayState'] as object),
      PositionTicks: ticks,
      IsPaused: !item,
    };
  }

  function handle(method: string, url: URL, body?: unknown): { status: number; json?: unknown } {
    const query = Object.fromEntries(url.searchParams);
    calls.push({ method, path: url.pathname, query, ...(body === undefined ? {} : { body }) });
    if (method === 'GET' && url.pathname === '/Sessions') {
      return {
        status: 200,
        json: sessions.filter((s) => s['UserId'] === query['controllableByUserId']),
      };
    }
    const match = /^\/Sessions\/([^/]+)\/(Playing|Command)(?:\/(\w+))?$/.exec(url.pathname);
    if (!match || method !== 'POST') return { status: 404 };
    const session = find(decodeURIComponent(match[1] ?? ''));
    if (!session || !session['SupportsRemoteControl']) return { status: 404 };
    const state = session['PlayState'] as Record<string, unknown>;
    const queue = queues.get(session['Id'] as string);
    if (match[2] === 'Command') {
      const command = body as { Name?: string; Arguments?: Record<string, string> } | undefined;
      if (command?.Name === 'SetVolume')
        state['VolumeLevel'] = Number(command.Arguments?.['Volume']);
      return { status: 204 };
    }
    switch (match[3]) {
      case undefined: {
        const ids = (query['ItemIds'] ?? '').split(',').filter(Boolean);
        const at = Number(query['StartIndex'] ?? 0);
        queues.set(session['Id'] as string, { ids, at });
        setItem(session, ids[at], Number(query['StartPositionTicks'] ?? 0));
        return { status: 204 };
      }
      case 'Pause':
        state['IsPaused'] = true;
        return { status: 204 };
      case 'Unpause':
        state['IsPaused'] = false;
        return { status: 204 };
      case 'Seek':
        state['PositionTicks'] = Number(query['SeekPositionTicks'] ?? 0);
        return { status: 204 };
      case 'NextTrack':
      case 'PreviousTrack': {
        if (!queue) return { status: 204 };
        queue.at = Math.min(
          queue.ids.length - 1,
          Math.max(0, queue.at + (match[3] === 'NextTrack' ? 1 : -1)),
        );
        setItem(session, queue.ids[queue.at]);
        state['IsPaused'] = false;
        return { status: 204 };
      }
      case 'Stop':
        setItem(session, undefined);
        return { status: 204 };
      default:
        return { status: 404 };
    }
  }

  return {
    calls,
    sessions,
    handle,
    /** Let the fake TV play on by `seconds`. */
    advance(seconds: number) {
      const state = find('s-tv')?.['PlayState'] as Record<string, number> | undefined;
      if (state) state['PositionTicks'] = (state['PositionTicks'] ?? 0) + seconds * TICKS;
    },
    tv: () => find('s-tv') as Record<string, unknown>,
  };
}
