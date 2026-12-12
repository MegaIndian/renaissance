import type { Session } from '@renaissance/core';
import { createPinRecord } from '@renaissance/core/profiles';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';

import ProfilesScreen from '@/app/profiles';
import WhoIsListening from '@/app/who';
import { resetKvForTests, setItem } from '@/lib/kv';
import { resetPlayerForTests } from '@/lib/player';
import { digest, profilesStore, resetProfilesForTests } from '@/lib/profiles';
import { toastStore } from '@/lib/toast';
import { pinVault } from '@/lib/vault';
import { server, session, signIn } from '@/test/fixtures';
import { renderWithApp } from '@/test/render';
import { router } from '@/test/router';

jest.mock('expo-router', () =>
  jest.requireActual<{ expoRouterMock: () => unknown }>('@/test/router').expoRouterMock(),
);

const kid: Session = { server, userId: 'u-kid', userName: 'Kid', token: 'tok-kid' };
const ashaId = `${server.id}:${session.userId}`;
const kidId = `${server.id}:${kid.userId}`;

async function twoProfiles(kidOptions: { pin: boolean; hideExplicit: boolean }): Promise<void> {
  signIn();
  setItem(`renaissance.profile.${kidId}`, JSON.stringify(kidOptions));
  if (kidOptions.pin)
    await pinVault.save(kidId, await createPinRecord('2468', 'salt-salt', digest));
  profilesStore.set({
    ready: true,
    list: {
      version: 1,
      active: ashaId,
      accounts: [
        { ...session, lastUsed: 2 },
        { ...kid, lastUsed: 1 },
      ],
    },
    options: {
      [ashaId]: { pin: false, hideExplicit: false },
      [kidId]: kidOptions,
    },
    askOnLaunch: true,
    picking: true,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  resetKvForTests();
  resetProfilesForTests();
  resetPlayerForTests();
  toastStore.set(null);
});

describe("Who's listening", () => {
  it('lists every profile with what marks it, and asks for the PIN before switching', async () => {
    await twoProfiles({ pin: true, hideExplicit: true });
    await renderWithApp(<WhoIsListening />);
    expect(screen.getByText("Who's listening?")).toBeTruthy();
    expect(screen.getByLabelText('Asha, Listening now')).toBeTruthy();
    expect(screen.getByLabelText('Kid, Kid-safe, PIN')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('who-Kid'));
    expect(await screen.findByText("Enter Kid's PIN")).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId('pin-input'), '0000');
    expect(await screen.findByText('Wrong PIN. 4 more tries before a short wait.')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('who-close'));
    expect(profilesStore.get().picking).toBe(false);
    expect(router.back).toHaveBeenCalled();
  });
});

describe('Settings > Profiles', () => {
  it('shows each profile, the PIN for the active one, kid-safe, and the launch question', async () => {
    await twoProfiles({ pin: false, hideExplicit: true });
    await renderWithApp(<ProfilesScreen />);
    expect(screen.getByTestId('profile-Asha')).toBeTruthy();
    expect(screen.getByTestId('profile-Kid')).toBeTruthy();
    expect(screen.getByText('Switch to Kid')).toBeTruthy();
    expect(screen.getByTestId('set-pin')).toBeTruthy();
    expect(screen.getByTestId('kid-safe-Kid').props.value).toBe(true);
    // No parent has a PIN yet, so kid-safe turns off without one.
    await fireEvent(screen.getByTestId('kid-safe-Kid'), 'valueChange', false);
    await waitFor(() =>
      expect(toastStore.get()?.message).toBe('Explicit songs shown again for Kid.'),
    );
    await fireEvent(screen.getByTestId('ask-on-launch'), 'valueChange', false);
    expect(profilesStore.get().askOnLaunch).toBe(false);
    await fireEvent.press(screen.getByTestId('add-profile'));
    expect(router.push).toHaveBeenCalledWith({ pathname: '/sign-in', params: { add: '1' } });
  });

  it('sets a PIN typed twice, and asks again when the two differ', async () => {
    await twoProfiles({ pin: false, hideExplicit: false });
    await renderWithApp(<ProfilesScreen />);
    await fireEvent.press(screen.getByTestId('set-pin'));
    await fireEvent.changeText(screen.getByTestId('pin-input'), '1234');
    await fireEvent.changeText(screen.getByTestId('pin-again'), '4321');
    expect(await screen.findByText('The two PINs are different.')).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId('pin-input'), '1234');
    await fireEvent.changeText(screen.getByTestId('pin-again'), '1234');
    await waitFor(() => expect(toastStore.get()?.message).toBe('PIN set for Asha.'));
    expect(profilesStore.get().options[ashaId]?.pin).toBe(true);
    expect(await pinVault.load(ashaId)).not.toBeNull();
  });
});
