import AVFoundation
import ExpoModulesCore

/**
 * The equalizer's bridge (F31, ADR 0003). JavaScript sends the curve for the output that is playing
 * (`setCurve`), reads that output (`currentRoute`) and hears when it changes (`onRouteChange`).
 * The audio work is in EqTap.swift: every item react-native-track-player hands its AVPlayer gets
 * an audio tap with ten peaking filters, so RNTP itself is untouched.
 */
public class RenaissanceEqModule: Module {
  private var routeObserver: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("RenaissanceEq")

    Events("onRouteChange")

    OnCreate {
      EqHook.install()
    }

    Function("setCurve") { (enabled: Bool, gains: [Double], preamp: Double) in
      EqSettings.shared.update(enabled: enabled, gains: gains, preamp: preamp)
    }

    Function("currentRoute") { () -> [String: String] in
      RenaissanceEqModule.route()
    }

    /** What the tap did since the last call: for checking it on a simulator or device. */
    Function("stats") { () -> [String: Any] in
      EqStats.shared.read()
    }

    OnStartObserving {
      self.routeObserver = NotificationCenter.default.addObserver(
        forName: AVAudioSession.routeChangeNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        self?.sendEvent("onRouteChange", RenaissanceEqModule.route())
      }
    }

    OnStopObserving {
      if let observer = self.routeObserver {
        NotificationCenter.default.removeObserver(observer)
      }
      self.routeObserver = nil
    }
  }

  static func route() -> [String: String] {
    guard let output = AVAudioSession.sharedInstance().currentRoute.outputs.first else {
      return ["portType": "", "portName": "", "uid": ""]
    }
    return [
      "portType": output.portType.rawValue,
      "portName": output.portName,
      "uid": output.uid,
    ]
  }
}
