/**
 * The AirPlay route picker's native module (F50, ADR 0022): iOS only. On a platform without it
 * (Android, the web build, Jest) `RenaissanceAirPlay` and `RoutePickerView` are null and the app
 * shows no AirPlay button.
 */
import { requireNativeView, requireOptionalNativeModule } from 'expo';
import type { ComponentType } from 'react';
import type { ColorValue, ViewProps } from 'react-native';

import type { AudioRoute } from '@renaissance/core/airplay';

export interface RenaissanceAirPlayModule {
  currentRoute(): AudioRoute;
  deviceName(): string;
  addListener(event: 'onRouteChange', listener: (route: AudioRoute) => void): { remove(): void };
}

export interface RoutePickerViewProps extends ViewProps {
  tint?: ColorValue;
  activeTint?: ColorValue;
}

export const RenaissanceAirPlay =
  requireOptionalNativeModule<RenaissanceAirPlayModule>('RenaissanceAirPlay');

export const RoutePickerView: ComponentType<RoutePickerViewProps> | null = RenaissanceAirPlay
  ? requireNativeView<RoutePickerViewProps>('RenaissanceAirPlay')
  : null;
