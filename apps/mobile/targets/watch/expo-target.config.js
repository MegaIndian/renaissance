/**
 * The Apple Watch remote (F54, ADR 0028), added to the iOS project by @bacons/apple-targets at
 * prebuild. A SwiftUI watch app paired with the phone app; it plays nothing itself.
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
  // The dark theme's primary from packages/design (the watch is always dark); a test keeps them equal.
  colors: { $accent: '#2f6fe0' },
  frameworks: ['SwiftUI', 'WatchConnectivity'],
};
