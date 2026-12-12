/* global jest */
/**
 * react-native-google-cast without the native SDK: no session and no devices, the enums the app
 * reads, and the calls as jest mocks. Session hand-off is tested with fakes in `lib/cast`.
 */
const subscription = () => ({ remove: jest.fn() });

const CastContext = {
  getCastState: jest.fn(() => Promise.resolve('noDevicesAvailable')),
  onCastStateChanged: jest.fn(subscription),
  showCastDialog: jest.fn(() => Promise.resolve(true)),
  discoveryManager: { startDiscovery: jest.fn(() => Promise.resolve()) },
  sessionManager: {
    endCurrentSession: jest.fn(() => Promise.resolve()),
    getCurrentCastSession: jest.fn(() => Promise.resolve(null)),
    onSessionStarting: jest.fn(subscription),
    onSessionStarted: jest.fn(subscription),
    onSessionResumed: jest.fn(subscription),
    onSessionStartFailed: jest.fn(subscription),
    onSessionEnded: jest.fn(subscription),
  },
};

module.exports = {
  __esModule: true,
  default: CastContext,
  CastContext,
  CastState: {
    NO_DEVICES_AVAILABLE: 'noDevicesAvailable',
    NOT_CONNECTED: 'notConnected',
    CONNECTING: 'connecting',
    CONNECTED: 'connected',
  },
  MediaStreamType: { BUFFERED: 'buffered', LIVE: 'live', NONE: 'none' },
};
