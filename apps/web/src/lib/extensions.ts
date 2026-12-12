/**
 * The web app's extension slots (F74, ADR 0037). Built-in features register a song menu item or a
 * Home row here; screens list the slot. Only code in this repo registers: there is no way to load a
 * plugin from outside the app.
 */
import type { Track } from '@renaissance/core';
import { createExtensionRegistry } from '@renaissance/core/extensions';
import type { ExtensionEntry } from '@renaissance/core/extensions';
import type { ComponentType } from 'react';

import type { IconName } from '../components/Icon';

export interface TrackMenuExtension extends ExtensionEntry {
  /** An i18n key in a namespace the screens that show song menus load (`tracks`). */
  labelKey: string;
  icon?: IconName;
  /** Hidden for songs it does not apply to. */
  visible?: (track: Track) => boolean;
  run: (track: Track) => void;
}

export interface HomeRowExtension extends ExtensionEntry {
  /** An i18n key in the `home` namespace. */
  titleKey: string;
  /** A lazy chunk, so a row adds nothing to the shell. */
  load: () => Promise<{ default: ComponentType }>;
}

export interface WebExtensionSlots {
  trackMenu: TrackMenuExtension;
  homeRow: HomeRowExtension;
}

export const extensions = createExtensionRegistry<WebExtensionSlots>();
