import { screen } from '@testing-library/react-native';

import type { WatchLinkStatus } from '../../modules/renaissance-watch';
import { renderWithApp } from '@/test/render';

import { WatchRow } from './WatchRow';

const mockStatus: { current: WatchLinkStatus } = {
  current: { supported: true, paired: true, installed: true, reachable: true },
};
const mockSend: {
  library: unknown;
  progress: { total: number; sent: number; failed: number };
} = { library: null, progress: { total: 0, sent: 0, failed: 0 } };

jest.mock('../../modules/renaissance-watch', () => ({
  RenaissanceWatch: {
    setState: () => undefined,
    status: () => mockStatus.current,
    watchLibrary: () => mockSend.library,
    sendProgress: () => mockSend.progress,
    addListener: () => ({ remove: () => undefined }),
  },
}));

afterEach(() => {
  mockSend.library = null;
  mockSend.progress = { total: 0, sent: 0, failed: 0 };
});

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

  it('shows the room the songs on the watch take and how sending is going (F55)', async () => {
    mockSend.library = {
      kind: 'library',
      used: 120_000_000,
      cap: 1_000_000_000,
      trackIds: ['t1'],
    };
    mockSend.progress = { total: 12, sent: 3, failed: 1 };
    await show({});
    expect(screen.getByText('On the watch: 120 MB of 1 GB')).toBeTruthy();
    expect(screen.getByText('Sending to the watch: 3 of 12')).toBeTruthy();
    expect(screen.getByText('1 song could not be sent')).toBeTruthy();
  });

  it('says when the watch is full', async () => {
    mockSend.library = {
      kind: 'library',
      used: 250_000_000,
      cap: 250_000_000,
      trackIds: ['t1'],
      fullAt: 1,
    };
    await show({});
    expect(screen.getByText(/The watch is full/)).toBeTruthy();
  });
});
