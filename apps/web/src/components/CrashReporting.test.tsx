import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { HubClient } from '@renaissance/core';
import { afterEach, describe, expect, it } from 'vitest';

import { crashConsent } from '../lib/crash-consent';
import { hubStore } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { signInFake } from '../test/fakes';
import { renderApp } from '../test/render';

function hubWith(answer: { forwarding: boolean; host?: string }): void {
  hubStore.set({
    client: { crashReporting: async () => answer } as unknown as HubClient,
    status: 'ready',
    userId: 'u1',
  });
}

describe('Settings, Crash reports', () => {
  afterEach(() => {
    localStorage.clear();
    hubStore.set({ client: null, status: 'off', userId: null });
  });

  it('asks once, says what is sent and that it stays on the hub without an error service', async () => {
    setLanguage('en');
    signInFake();
    hubWith({ forwarding: false });
    renderApp('/settings');
    const user = userEvent.setup();
    expect(await screen.findByText(/Send crash reports from this device to help/)).toBeTruthy();
    expect(screen.getByText(/Never your sign-in, your name, your server's address/)).toBeTruthy();
    expect(await screen.findByText(/reports go only to its own error log/)).toBeTruthy();
    expect(crashConsent()).toBeNull();

    await user.click(screen.getByRole('button', { name: 'No thanks' }));
    expect(crashConsent()).toBe('off');
    // Answered: no question again, a switch instead.
    expect(screen.queryByRole('button', { name: 'Send reports' })).toBeNull();
    const toggle = screen.getByRole('checkbox', { name: /Send crash reports from this device/ });
    expect((toggle as HTMLInputElement).checked).toBe(false);
    await user.click(toggle);
    expect(crashConsent()).toBe('errors');
    await user.click(screen.getByRole('checkbox', { name: /Include what was playing/ }));
    expect(crashConsent()).toBe('playing');
  });

  it('names the error service when the hub has one, and can include what was playing', async () => {
    setLanguage('en');
    signInFake();
    hubWith({ forwarding: true, host: 'glitchtip.example' });
    renderApp('/settings');
    const user = userEvent.setup();
    expect(await screen.findByText(/Reports go to glitchtip\.example/)).toBeTruthy();
    await user.click(screen.getByRole('checkbox', { name: /Include what was playing/ }));
    await user.click(screen.getByRole('button', { name: 'Send reports' }));
    expect(crashConsent()).toBe('playing');
    expect(await screen.findByText('Crash reports on for this device')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(crashConsent()).toBeNull();
  });
});
