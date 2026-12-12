import { describe, expect, it } from 'vitest';

import { REDACTED, redactLogRow, redactText, redactValue } from '../src/redact';

const TOKEN = '0123456789abcdef0123456789abcdef';

describe('redactText (error-log text never carries a token)', () => {
  it('query parameters in a stream URL', () => {
    const url = `https://jf.home/Audio/abc/universal?UserId=u1&api_key=${TOKEN}&Container=mp3`;
    expect(redactText(url)).toBe(
      `https://jf.home/Audio/abc/universal?UserId=u1&api_key=${REDACTED}&Container=mp3`,
    );
    expect(redactText(`/Items/1/Download?ApiKey=${TOKEN}`)).toBe(
      `/Items/1/Download?ApiKey=${REDACTED}`,
    );
    expect(redactText(`x?access_token=${TOKEN}#t=3`)).toBe(`x?access_token=${REDACTED}#t=3`);
  });

  it('headers', () => {
    expect(redactText(`X-Emby-Token: ${TOKEN}`)).toBe(`X-Emby-Token: ${REDACTED}`);
    expect(redactText(`Authorization: Bearer ${TOKEN}`)).toBe(`Authorization: Bearer ${REDACTED}`);
    const mb = `Authorization: MediaBrowser Client="Renaissance", Device="Web", Token="${TOKEN}"`;
    expect(redactText(mb)).toBe(
      `Authorization: MediaBrowser Client="Renaissance", Device="Web", Token="${REDACTED}"`,
    );
  });

  it('JSON, escaped JSON and key: value', () => {
    expect(redactText(`{"AccessToken":"${TOKEN}","User":"sahil"}`)).toBe(
      `{"AccessToken":"${REDACTED}","User":"sahil"}`,
    );
    expect(redactText(`{\\"api_key\\": \\"${TOKEN}\\"}`)).toBe(
      `{\\"api_key\\": \\"${REDACTED}\\"}`,
    );
    expect(redactText(`failed with token: ${TOKEN} after 3 tries`)).toBe(
      `failed with token: ${REDACTED} after 3 tries`,
    );
    expect(redactText(`password='hunter2'`)).toBe(`password='${REDACTED}'`);
  });

  it('URL-encoded pairs', () => {
    expect(redactText(`next=%2FAudio%3Fapi_key%3D${TOKEN}%26Static%3Dtrue`)).toBe(
      `next=%2FAudio%3Fapi_key%3D${REDACTED}%26Static%3Dtrue`,
    );
  });

  it('JWT-looking values, Bearer tokens and URL passwords anywhere', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlX2hlcmU';
    expect(redactText(`session ${jwt} expired`)).toBe(`session ${REDACTED} expired`);
    expect(redactText(`sent Bearer ${TOKEN}`)).toBe(`sent Bearer ${REDACTED}`);
    expect(redactText(`cut ${jwt.slice(0, 30)}`)).toBe(`cut ${REDACTED}`);
    expect(redactText('https://sahil:pa55@jf.home/web')).toBe(`https://${REDACTED}@jf.home/web`);
  });

  it('leaves ordinary text, ids and counts alone', () => {
    const plain = `a song would not play: /Items/${TOKEN}/Images/Primary (tokenCount=3, at 12:30); basic search failed, bearer of bad news`;
    expect(redactText(plain)).toBe(plain);
    expect(redactText('')).toBe('');
  });

  it('stays fast on long, hostile text', () => {
    const hostile = `${'a-'.repeat(20_000)}${'a.'.repeat(20_000)}${'token '.repeat(5_000)}`;
    const started = performance.now();
    redactText(hostile);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('redactValue and redactLogRow', () => {
  it('replaces secret-named fields and redacts strings to any depth', () => {
    expect(
      redactValue({
        url: `https://jf.home/a?api_key=${TOKEN}`,
        headers: { 'X-Emby-Token': TOKEN, Accept: 'audio/*' },
        list: [`token=${TOKEN}`, 3, null],
        apiKey: '',
        tokenCount: 3,
        authorizationUrl: 'https://jf.home/login',
      }),
    ).toEqual({
      url: `https://jf.home/a?api_key=${REDACTED}`,
      headers: { 'X-Emby-Token': REDACTED, Accept: 'audio/*' },
      list: [`token=${REDACTED}`, 3, null],
      apiKey: '',
      tokenCount: 3,
      authorizationUrl: 'https://jf.home/login',
    });
  });

  it('redacts a row message and detail and keeps the rest', () => {
    const row = {
      id: 4,
      at: '2026-12-12T10:00:00Z',
      kind: 'playback',
      message: `GET /Audio/1?api_key=${TOKEN} failed`,
      detail: { src: `/Audio/1?ApiKey=${TOKEN}` },
    };
    expect(redactLogRow(row)).toEqual({
      ...row,
      message: `GET /Audio/1?api_key=${REDACTED} failed`,
      detail: { src: `/Audio/1?ApiKey=${REDACTED}` },
    });
    const bare = { message: 'fine' };
    expect(redactLogRow(bare)).toEqual(bare);
  });
});
