/**
 * AirPlay (F50): which output the song plays on and whether the AirPlay button shows. Pure, so the
 * phone and the browser read the same rules: the phone feeds it the audio session's route, the
 * browser the media element's playback-target events.
 */

/** One output of the audio session's current route, as iOS names it (`AVAudioSessionPort`). */
export interface AudioRoute {
  /** `AVAudioSession.Port` raw value, such as `Speaker`, `AirPlay` or `BluetoothA2DPOutput`. */
  portType: string;
  /** The output's own name, such as `Living Room TV` or `Sahil's AirPods`. */
  portName: string;
}

/** The ports that are the device itself; the route is named after the device then. */
const BUILT_IN = new Set(['Speaker', 'Receiver', 'BuiltInSpeaker', 'BuiltInReceiver']);

/** The ports that send the sound to another device: the button shows as on for these. */
const AWAY = new Set([
  'AirPlay',
  'BluetoothA2DPOutput',
  'BluetoothLE',
  'BluetoothHFP',
  'HDMI',
  'CarAudio',
  'USBAudio',
]);

/**
 * The name to show for where the song plays: the device's own name (`iPhone`, `iPad`, `Mac`) for
 * its speaker or no route at all, else the output's name (`Living Room TV`). A wired headset with
 * no name falls back to the device too.
 */
export function routeName(route: AudioRoute | null | undefined, device: string): string {
  if (!route || BUILT_IN.has(route.portType)) return device;
  const name = route.portName.trim();
  return name || device;
}

/** True when the song plays on another device: AirPlay, Bluetooth, a car, HDMI or USB audio. */
export function isAwayRoute(route: AudioRoute | null | undefined): boolean {
  return !!route && AWAY.has(route.portType);
}

/** True when the route is AirPlay itself (a TV, a HomePod, a speaker). */
export function isAirPlayRoute(route: AudioRoute | null | undefined): boolean {
  return route?.portType === 'AirPlay';
}

/**
 * Whether the phone shows the AirPlay button: on iOS (iPhone, iPad, and the iPad app on a Mac)
 * when the route picker module is in the build. Android and the web build of the app have none.
 */
export function showRoutePicker(os: string, hasPicker: boolean): boolean {
  return os === 'ios' && hasPicker;
}

/** True in a browser with Safari's AirPlay picker (Safari on a Mac, iPad or iPhone). */
export function browserHasAirPlay(win: object): boolean {
  return 'WebKitPlaybackTargetAvailabilityEvent' in win;
}

/**
 * The browser's AirPlay state: `supported` when the browser has the picker at all (Safari on a Mac,
 * iPad or iPhone), `available` once an element reported a target on the network, `wireless` while
 * the song plays on one.
 */
export interface WebAirPlayState {
  supported: boolean;
  available: boolean;
  wireless: boolean;
}

export const WEB_AIRPLAY_HIDDEN: WebAirPlayState = {
  supported: false,
  available: false,
  wireless: false,
};

/**
 * The state after a `webkitplaybacktargetavailabilitychanged` event: `available` follows the
 * event's `availability` (`available` or `not-available`). Playing on a target keeps the button,
 * so a person can always move the song back to the computer.
 */
export function onTargetAvailability(
  state: WebAirPlayState,
  availability: string,
): WebAirPlayState {
  if (!state.supported) return state;
  return { ...state, available: availability === 'available' };
}

/** The state after `webkitcurrentplaybacktargetiswirelesschanged`. */
export function onWirelessChange(state: WebAirPlayState, wireless: boolean): WebAirPlayState {
  if (!state.supported) return state;
  return { ...state, wireless };
}

/** The browser shows its AirPlay button only when a target exists or the song is on one. */
export function showWebAirPlay(state: WebAirPlayState): boolean {
  return state.supported && (state.available || state.wireless);
}
