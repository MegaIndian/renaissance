/**
 * Config plugin for CarPlay (F52, ADR 0026). At prebuild it:
 * - declares the CarPlay scene in Info.plist beside the phone's window scene;
 * - adds the `com.apple.developer.carplay-audio` entitlement (a real iPhone needs Apple to grant it
 *   to the team; the Simulator does not check);
 * - adds the CarPlay scene delegate to the generated `SceneDelegate.swift`, with the cold start:
 *   when the car opens the app before the phone has, React Native starts in a window held off
 *   screen, and the phone's scene takes that window over when it connects, so one React tree runs.
 */
/* eslint-disable @typescript-eslint/no-require-imports -- Expo loads config plugins as CommonJS */
const fs = require('fs');
const path = require('path');
const {
  IOSConfig,
  withDangerousMod,
  withEntitlementsPlist,
  withInfoPlist,
} = require('expo/config-plugins');

const CARPLAY_ROLE = 'CPTemplateApplicationSceneSessionRoleApplication';
const MARK = '// renaissance-carplay';

const IMPORTS = `import CarPlay
import React
internal import RenaissanceCarPlay
`;

const OVERRIDE = `  ${MARK}: a cold start from the car already started React Native; take its window over.
  override func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    if let windowScene = scene as? UIWindowScene, let held = CarPlayReactWindow.adopt(in: windowScene) {
      window = held
      // What super would hand on: the link or activity that brought the phone's scene up.
      if !connectionOptions.urlContexts.isEmpty {
        self.scene(scene, openURLContexts: connectionOptions.urlContexts)
      }
      connectionOptions.userActivities.forEach { self.scene(scene, continue: $0) }
      return
    }
    super.scene(scene, willConnectTo: session, options: connectionOptions)
  }
`;

const CARPLAY = `
${MARK}: the car's scene (F52). The templates live in the RenaissanceCarPlay module.
@objc(CarPlaySceneDelegate)
class CarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
  func templateApplicationScene(
    _ templateApplicationScene: CPTemplateApplicationScene,
    didConnect interfaceController: CPInterfaceController
  ) {
    CarPlayReactWindow.startIfNeeded()
    RenaissanceCarPlayHub.shared.connect(interfaceController)
  }

  func templateApplicationScene(
    _ templateApplicationScene: CPTemplateApplicationScene,
    didDisconnectInterfaceController interfaceController: CPInterfaceController
  ) {
    RenaissanceCarPlayHub.shared.disconnect()
  }
}

/// React Native for a car that opened the app before the phone did.
enum CarPlayReactWindow {
  private static var held: UIWindow?

  static func startIfNeeded() {
    guard held == nil,
      let provider = UIApplication.shared.delegate as? ExpoReactNativeFactoryProvider,
      provider.window == nil,
      let factory = provider.reactNativeFactory
    else { return }
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
    factory.startReactNative(
      withModuleName: provider.reactNativeFactoryModuleName,
      in: window,
      initialProperties: nil,
      launchOptions: nil
    )
    held = window
    provider.window = window
  }

  static func adopt(in windowScene: UIWindowScene) -> UIWindow? {
    guard let window = held else { return nil }
    held = nil
    window.windowScene = windowScene
    window.frame = windowScene.coordinateSpace.bounds
    window.makeKeyAndVisible()
    return window
  }
}
`;

function patchSceneDelegate(source) {
  if (source.includes(MARK)) return source;
  const importLine = 'internal import Expo\n';
  const hook = '  // Extension point for config plugins.\n';
  if (!source.includes(importLine) || !source.includes(hook)) {
    throw new Error(
      'renaissance-carplay: SceneDelegate.swift is not the Expo template this plugin knows; update the plugin.',
    );
  }
  return source.replace(importLine, importLine + IMPORTS).replace(hook, hook + OVERRIDE) + CARPLAY;
}

module.exports = function withCarPlay(config) {
  config = withInfoPlist(config, (cfg) => {
    const manifest = cfg.modResults.UIApplicationSceneManifest ?? {};
    const scenes = manifest.UISceneConfigurations ?? {};
    scenes[CARPLAY_ROLE] = [
      {
        UISceneClassName: 'CPTemplateApplicationScene',
        UISceneConfigurationName: 'CarPlay',
        UISceneDelegateClassName: '$(PRODUCT_MODULE_NAME).CarPlaySceneDelegate',
      },
    ];
    manifest.UISceneConfigurations = scenes;
    cfg.modResults.UIApplicationSceneManifest = manifest;
    return cfg;
  });
  config = withEntitlementsPlist(config, (cfg) => {
    cfg.modResults['com.apple.developer.carplay-audio'] = true;
    return cfg;
  });
  config = withDangerousMod(config, [
    'ios',
    (cfg) => {
      const name = IOSConfig.XcodeUtils.getProjectName(cfg.modRequest.projectRoot);
      const file = path.join(cfg.modRequest.platformProjectRoot, name, 'SceneDelegate.swift');
      fs.writeFileSync(file, patchSceneDelegate(fs.readFileSync(file, 'utf8')));
      return cfg;
    },
  ]);
  return config;
};

module.exports.patchSceneDelegate = patchSceneDelegate;
