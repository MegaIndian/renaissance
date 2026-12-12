import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setLanguage } from '../lib/i18n';
import { renderWithI18n } from '../test/render';
import { browserHasAirPlay } from '@renaissance/core/airplay';

import { AirPlayButton } from './AirPlayButton';

/** An `<audio>` with Safari's AirPlay picker and a settable wireless flag. */
function safariAudio() {
  const el = document.createElement('audio') as HTMLAudioElement & {
    webkitShowPlaybackTargetPicker: () => void;
    webkitCurrentPlaybackTargetIsWireless: boolean;
  };
  el.webkitShowPlaybackTargetPicker = vi.fn();
  el.webkitCurrentPlaybackTargetIsWireless = false;
  return el;
}

function availability(el: HTMLMediaElement, value: 'available' | 'not-available') {
  const event = Object.assign(new Event('webkitplaybacktargetavailabilitychanged'), {
    availability: value,
  });
  act(() => {
    el.dispatchEvent(event);
  });
}

const win = window as unknown as Record<string, unknown>;

describe('AirPlayButton (web)', () => {
  beforeEach(() => setLanguage('en'));
  afterEach(() => {
    delete win.WebKitPlaybackTargetAvailabilityEvent;
  });

  it('knows Safari by its availability event', () => {
    expect(browserHasAirPlay({})).toBe(false);
    expect(browserHasAirPlay({ WebKitPlaybackTargetAvailabilityEvent: class {} })).toBe(true);
  });

  it('stays hidden outside Safari even when an event arrives', () => {
    const el = safariAudio();
    renderWithI18n(<AirPlayButton elements={() => [el]} />);
    availability(el, 'available');
    expect(screen.queryByTestId('airplay-button')).toBeNull();
  });

  it('in Safari, shows once a target is available, opens the picker on the playing element', () => {
    win.WebKitPlaybackTargetAvailabilityEvent = class {};
    const playing = safariAudio();
    const spare = safariAudio();
    renderWithI18n(<AirPlayButton elements={() => [playing, spare]} />);
    expect(screen.queryByTestId('airplay-button')).toBeNull();
    availability(spare, 'available');
    const button = screen.getByRole('button', { name: 'AirPlay' });
    fireEvent.click(button);
    expect(playing.webkitShowPlaybackTargetPicker).toHaveBeenCalledTimes(1);
    expect(spare.webkitShowPlaybackTargetPicker).not.toHaveBeenCalled();
    // The idle spare saying `not-available` does not hide a target the other one reported.
    availability(playing, 'available');
    availability(spare, 'not-available');
    expect(screen.getByTestId('airplay-button')).toBeTruthy();
    availability(playing, 'not-available');
    expect(screen.queryByTestId('airplay-button')).toBeNull();
  });

  it('says the song is on an AirPlay device while it plays there', () => {
    win.WebKitPlaybackTargetAvailabilityEvent = class {};
    const el = safariAudio();
    renderWithI18n(<AirPlayButton elements={() => [el]} />);
    availability(el, 'available');
    el.webkitCurrentPlaybackTargetIsWireless = true;
    act(() => {
      el.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'));
    });
    expect(screen.getByRole('button', { name: 'Playing on an AirPlay device' })).toBeTruthy();
  });
});
