import { describe, expect, it } from 'vitest';

import {
  DiagnosticsExport,
  buildDiagnostics,
  diagnosticsFileName,
  plainAddress,
  redactDetail,
} from '../src/diagnostics';
import type { DiagnosticsInput } from '../src/diagnostics';
import { defaultSettings } from '../src/settings';

const now = new Date('2026-12-10T08:35:00.123Z');

function input(overrides: Partial<DiagnosticsInput> = {}): DiagnosticsInput {
  return {
    app: { version: '0.0.1', commit: 'abc1234', platform: 'web' },
    server: { url: 'https://music.example.com', userName: 'Sahil' },
    library: { tracks: 1200, albums: 90, artists: 40, playlists: 6, syncedAt: now.toISOString() },
    settings: defaultSettings,
    logSource: 'device',
    entries: [],
    now,
    ...overrides,
  };
}

describe('diagnostics export', () => {
  it('carries the version, commit, server, library figures, settings and log, and parses', () => {
    const out = buildDiagnostics(
      input({
        entries: [
          {
            id: -1,
            at: now.toISOString(),
            source: 'web',
            level: 'error',
            kind: 'playback',
            message: 'a song would not play',
            detail: { id: 't1', reason: 'decode' },
          },
        ],
      }),
    );
    expect(DiagnosticsExport.parse(out)).toEqual(out);
    expect(out.exportedAt).toBe('2026-12-10T08:35:00.123Z');
    expect(out.app).toEqual({ version: '0.0.1', commit: 'abc1234', platform: 'web' });
    expect(out.server).toEqual({ url: 'https://music.example.com', userName: 'Sahil' });
    expect(out.library).toEqual({
      tracks: 1200,
      albums: 90,
      artists: 40,
      playlists: 6,
      lastRefresh: now.toISOString(),
    });
    expect(out.settings['mode']).toBe('simple');
    expect(out.log.source).toBe('device');
    expect(out.log.entries).toEqual([
      {
        at: now.toISOString(),
        source: 'web',
        level: 'error',
        kind: 'playback',
        message: 'a song would not play',
        detail: { id: 't1', reason: 'decode' },
      },
    ]);
  });

  it('signed out and before the first refresh: server and library are null, the log still goes', () => {
    const out = buildDiagnostics(input({ server: null, library: null }));
    expect(out.server).toBeNull();
    expect(out.library).toBeNull();
    expect(DiagnosticsExport.safeParse(out).success).toBe(true);
  });

  it('never writes a secret: no credentials, query or token fields', () => {
    expect(plainAddress('https://me:pw@music.example.com:8096/jf?api_key=x#y')).toBe(
      'https://music.example.com:8096/jf',
    );
    expect(plainAddress('http://192.168.1.5:8096')).toBe('http://192.168.1.5:8096');
    expect(
      redactDetail({
        accessToken: 'secret',
        api_key: 'k',
        apiKey: 'k',
        Authorization: 'MediaBrowser Token="x"',
        password: 'p',
        url: 'https://music.example.com/Audio/1/stream?api_key=k',
        reason: 'ok',
        line: 3,
      }),
    ).toEqual({ url: 'https://music.example.com/Audio/1/stream', reason: 'ok', line: 3 });
    const out = buildDiagnostics(
      input({
        server: { url: 'https://u:p@music.example.com?token=t', userName: 'Sahil' },
        entries: [
          {
            id: 1,
            at: now.toISOString(),
            source: 'hub',
            level: 'warn',
            kind: 'hub',
            message: 'slow',
            who: 'Mom',
            detail: { token: 't' },
          },
        ],
      }),
    );
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/token=|"t"|u:p@/);
    expect(out.log.entries[0]?.who).toBe('Mom');
  });

  it('names the file by the moment, without characters a file system refuses', () => {
    expect(diagnosticsFileName(now)).toBe('renaissance-log-2026-12-10T08-35-00Z.json');
  });
});
