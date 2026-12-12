import { screen } from '@testing-library/react-native';

import type { WatchLinkStatus } from '../../modules/renaissance-watch';
import { renderWithApp } from '@/test/render';

import { WatchRow } from './WatchRow';

const mockStatus: { current: WatchLinkStatus } = {
  current: { supported: true, paired: true, installed: true, reachable: true },
};

jest.mock('../../modules/renaissance-watch', () => ({
  RenaissanceWatch: {
    setState: () => undefined,
    status: () => mockStatus.current,
    addListener: () => ({ remove: () => undefined }),
  },
}));

function show(status: Partial<WatchLinkStatus>) {
  mockStatus.current = {
    supported: true,
    paired: true,
    installed: true,
    reachable: true,
    ...status,
  };
  return renderWithApp(<WatchRow />);
}

describe('WatchRow', () => {
  it('says the watch is connected', async () => {
    await show({});
    expect(screen.getByText('Apple Watch')).toBeTruthy();
    expect(screen.getByText(/^Connected\./)).toBeTruthy();
  });

  it('asks to open the watch app, or to install it', async () => {
    await show({ reachable: false });
    expect(screen.getByText(/Open Renaissance on the watch/)).toBeTruthy();
    await screen.unmount();
    await show({ installed: false, reachable: false });
    expect(screen.getByText(/Install Renaissance on the watch/)).toBeTruthy();
  });

  it('shows nothing without a paired watch', async () => {
    await show({ paired: false, installed: false, reachable: false });
    expect(screen.queryByTestId('watch-row')).toBeNull();
    await screen.unmount();
    await show({ supported: false });
    expect(screen.queryByTestId('watch-row')).toBeNull();
  });
});
