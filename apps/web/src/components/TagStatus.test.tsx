import { HubClientError } from '@renaissance/core';
import type { HubClient, TagStatus as TagStatusValue } from '@renaissance/core';
import { screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { hubStore } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { signInFake } from '../test/fakes';
import { renderApp } from '../test/render';

const base: TagStatusValue = {
  mode: 'recorded',
  total: 4,
  website: 1,
  guessed: 2,
  untagged: 1,
  queued: 1,
  running: false,
  monthCostUsd: 0.0002,
  monthCapUsd: 1,
  lastRun: {
    at: '2026-12-12T10:00:00Z',
    outcome: 'ended',
    sent: 4,
    stored: 2,
    malformed: 2,
    failed: 0,
    missing: 1,
    costUsd: 0.0002,
  },
};

function withHub(tagStatus: () => Promise<TagStatusValue>) {
  hubStore.set({
    client: { url: 'http://hub', tagStatus } as unknown as HubClient,
    status: 'ready',
    userId: 'u1',
  });
}

describe('Settings, Song tags', () => {
  afterEach(() => hubStore.set({ client: null, status: 'off', userId: null }));

  it('shows the counts and the last model run to an admin', async () => {
    setLanguage('en');
    signInFake();
    withHub(async () => base);
    renderApp('/settings');
    expect(
      await screen.findByText('1 from websites · 2 guessed by the model · 1 untagged, of 4 songs'),
    ).toBeInTheDocument();
    expect(screen.getByText('Model tagging replays recorded answers (test mode).')).toBeVisible();
    expect(
      screen.getByText(/2 of 4 songs tagged, 2 unreadable, 0 failed, 1 without an answer/),
    ).toBeVisible();
    expect(screen.getByText('This month: $0.00 of $1.00 · New songs waiting: 1')).toBeVisible();
  });

  it('says the model is off when the hub has no key', async () => {
    setLanguage('en');
    signInFake();
    withHub(async () => ({ ...base, mode: 'off', guessed: 0, untagged: 3, queued: 0 }));
    renderApp('/settings');
    expect(
      await screen.findByText('Model tagging is off: the service has no Anthropic key.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/This month/)).not.toBeInTheDocument();
  });

  it('a member sees nothing', async () => {
    setLanguage('en');
    signInFake();
    withHub(async () => {
      throw new HubClientError(403, 'forbidden');
    });
    renderApp('/settings');
    expect(await screen.findByRole('button', { name: 'Rebuild library' })).toBeInTheDocument();
    expect(screen.queryByTestId('tag-status')).not.toBeInTheDocument();
  });
});
