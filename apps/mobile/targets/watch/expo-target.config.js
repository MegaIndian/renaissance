/**
 * The Apple Watch app (F54, ADR 0028; F55, ADR 0040), added to the iOS project by
 * @bacons/apple-targets at prebuild. A SwiftUI watch app paired with the phone app: a remote for the
 * phone, and a player for the songs the phone sent.
 *
 * @type {import('@bacons/apple-targets/app.plugin').Config}
 */
module.exports = {
  type: 'watch',
  name: 'RenaissanceWatch',
  displayName: 'Renaissance',
  bundleIdentifier: '.watchkitapp',
  deploymentTarget: '10.0',
  icon: '../../assets/images/icon.png',
  // The dark theme's primary and danger from packages/design (the watch is always dark). The config
  // runs in plain Node at prebuild and cannot load the TypeScript tokens; a test keeps them equal.
  colors: { $accent: '#2f6fe0', danger: '#f87171' },
  frameworks: ['SwiftUI', 'WatchConnectivity', 'AVFoundation', 'MediaPlayer'],
};
