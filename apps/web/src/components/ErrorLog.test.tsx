import type { ClientErrorReport, ErrorLogRow, HubClient } from '@renaissance/core';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { localErrorsStore, reportError, setErrorSender } from '../lib/errors';
import { hubStore } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { renderWithI18n } from '../test/render';
import { ErrorLog } from './ErrorLog';

const TOKEN = '0123456789abcdef0123456789abcdef';

const row: ErrorLogRow = {
  id: 1,
  at: '2026-12-12T10:00:00.000Z',
  source: 'web',
  level: 'error',
  kind: 'playback',
  message: `GET https://jf.home/Audio/1/universal?api_key=${TOKEN} failed`,
  who: 'Sahil',
  detail: {
    src: `https://jf.home/Audio/1/universal?ApiKey=${TOKEN}`,
    authorization: `MediaBrowser Token="${TOKEN}"`,
    header: `X-Emby-Token: ${TOKEN}`,
  },
};

describe('Settings, Error log never shows or copies a token', () => {
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  afterEach(() => {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
    hubStore.set({ client: null, status: 'off', userId: null });
    localErrorsStore.set([]);
    setErrorSender(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('redacts the hub rows on screen and on the clipboard', async () => {
    setLanguage('en');
    const client = { errorLog: async () => [row] } as unknown as HubClient;
    hubStore.set({ client, status: 'ready', userId: 'u1' });
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { container } = renderWithI18n(<ErrorLog />);
    await user.click(await screen.findByRole('button', { name: 'Show error log' }));
    await screen.findByText(/api_key=\[redacted\] failed/);
    expect(container.textContent).not.toContain(TOKEN);
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = String((writeText.mock.calls[0] as unknown[])[0]);
    expect(copied).toContain('ApiKey=[redacted]');
    expect(copied).not.toContain(TOKEN);
  });

  it('keeps and sends this browser’s own reports without the token', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sent: ClientErrorReport[] = [];
    setErrorSender(async (report) => sent.push(report));
    reportError(
      'playback',
      `a song would not play: /Audio/2/universal?api_key=${TOKEN}`,
      { src: `/Audio/2/universal?api_key=${TOKEN}`, token: TOKEN },
      new Error(`fetch failed for /Audio/2?X-Emby-Token=${TOKEN}`),
    );
    expect(JSON.stringify(localErrorsStore.get())).not.toContain(TOKEN);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
    // A message near the hub's 500-character limit still fits once its token is replaced.
    reportError('crash', `${'x'.repeat(480)} password=abc`);
    expect(localErrorsStore.get()[0]!.message.length).toBeLessThanOrEqual(500);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.entries).toHaveLength(2);
    expect(JSON.stringify(sent)).not.toContain(TOKEN);
    expect(sent[0]!.entries[0]!.detail).toMatchObject({ token: '[redacted]' });
  });
});
