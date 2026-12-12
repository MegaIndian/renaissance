import {
  WEB_AIRPLAY_HIDDEN,
  onTargetAvailability,
  onWirelessChange,
  showWebAirPlay,
} from '@renaissance/core/airplay';
import type { WebAirPlayState } from '@renaissance/core/airplay';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Icon } from './Icon';
import { focusRing } from './focus';

/** Safari's AirPlay additions to a media element (not in the DOM typings). */
interface AirPlayElement extends HTMLMediaElement {
  webkitShowPlaybackTargetPicker?: () => void;
  webkitCurrentPlaybackTargetIsWireless?: boolean;
}

/** True in a browser with Safari's AirPlay picker (Safari on a Mac, iPad or iPhone). */
export function airPlaySupported(win: object = window): boolean {
  return 'WebKitPlaybackTargetAvailabilityEvent' in win;
}

const AVAILABILITY = 'webkitplaybacktargetavailabilitychanged';
const WIRELESS = 'webkitcurrentplaybacktargetiswirelesschanged';

/**
 * Safari's AirPlay button for Now playing (F50), its own chunk loaded only where Safari has the
 * picker. It shows once an element reports a target on the network (or while the song plays on
 * one) and opens Safari's picker on the element playing now. Safari tells no target's name, so the
 * line under it says only that the song plays on an AirPlay device.
 */
export function AirPlayButton({
  elements,
  className = '',
}: {
  /** The page's media elements, the one playing first (`audioElements` in lib/player). */
  elements: () => readonly HTMLMediaElement[];
  className?: string;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<WebAirPlayState>(() => ({
    ...WEB_AIRPLAY_HIDDEN,
    supported: airPlaySupported(),
  }));
  useEffect(() => {
    const els = elements() as readonly AirPlayElement[];
    const onAvailability = (event: Event): void => {
      const availability = (event as Event & { availability?: string }).availability ?? '';
      setState((s) => onTargetAvailability(s, availability));
    };
    const onWireless = (): void => {
      setState((s) =>
        onWirelessChange(
          s,
          els.some((el) => el.webkitCurrentPlaybackTargetIsWireless === true),
        ),
      );
    };
    for (const el of els) {
      el.addEventListener(AVAILABILITY, onAvailability);
      el.addEventListener(WIRELESS, onWireless);
    }
    onWireless();
    return () => {
      for (const el of els) {
        el.removeEventListener(AVAILABILITY, onAvailability);
        el.removeEventListener(WIRELESS, onWireless);
      }
    };
  }, [elements]);
  if (!showWebAirPlay(state)) return null;
  const label = state.wireless ? t('airplay.onTarget') : t('airplay.button');
  return (
    <button
      type="button"
      data-testid="airplay-button"
      aria-pressed={state.wireless}
      onClick={() =>
        (elements()[0] as AirPlayElement | undefined)?.webkitShowPlaybackTargetPicker?.()
      }
      className={`flex min-h-6 min-w-6 flex-col items-center gap-1 rounded-sm px-2 py-1 text-caption text-foreground ${focusRing} ${className}`}
    >
      <Icon name="airplay" className="size-5" />
      <span>{label}</span>
    </button>
  );
}
