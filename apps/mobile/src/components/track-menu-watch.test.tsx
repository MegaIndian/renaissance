import { act, fireEvent, screen } from '@testing-library/react-native';

import type { WatchLinkStatus, WatchSendRequest } from '../../modules/renaissance-watch';
import { closeTrackMenu, openTrackMenu } from '@/lib/menu';
import { signIn, signOutForTests, track } from '@/test/fixtures';
import { renderWithApp } from '@/test/render';

import { TrackMenu } from './TrackMenu';

const mockWatch: { status: WatchLinkStatus; sent: WatchSendRequest[] } = {
  status: { supported: true, paired: true, installed: true, reachable: true },
  sent: [],
};

jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));

jest.mock('../../modules/renaissance-watch', () => ({
  RenaissanceWatch: {
    setState: () => undefined,
    status: () => mockWatch.status,
    watchLibrary: () => null,
    sendProgress: () => ({ total: 0, sent: 0, failed: 0 }),
    send: (request: WatchSendRequest) => {
      mockWatch.sent.push(request);
      return request.songs.length;
    },
    cancelSends: () => undefined,
    addListener: () => ({ remove: () => undefined }),
  },
}));

describe('Send to watch in the song menu (F55)', () => {
  beforeEach(() => signIn());
  afterEach(async () => {
    await act(async () => closeTrackMenu());
    signOutForTests();
    mockWatch.sent = [];
  });

  it('sends the song with the watch app installed', async () => {
    mockWatch.status = { supported: true, paired: true, installed: true, reachable: false };
    await renderWithApp(<TrackMenu />);
    await act(async () => openTrackMenu({ track: track('1', { title: 'Carefree' }) }));
    await fireEvent.press(screen.getByTestId('menu-send-to-watch'));
    expect(mockWatch.sent[0]?.collection).toMatchObject({ kind: 'song', id: '1' });
    expect(mockWatch.sent[0]?.songs.map((x) => x.title)).toEqual(['Carefree']);
  });

  it('is not offered without the watch app', async () => {
    mockWatch.status = { supported: true, paired: true, installed: false, reachable: false };
    await renderWithApp(<TrackMenu />);
    await act(async () => openTrackMenu({ track: track('1') }));
    expect(screen.queryByTestId('menu-send-to-watch')).toBeNull();
  });
});
