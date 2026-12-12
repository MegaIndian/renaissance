import AVFoundation
import AVKit
import ExpoModulesCore
import UIKit

/**
 * AirPlay's bridge (F50, ADR 0022). `RoutePicker` is the system's own AirPlay button
 * (AVRoutePickerView): a tap opens the iOS route sheet, which lists the AirPlay targets on the
 * network and moves the whole audio session there. JavaScript reads where the sound goes now
 * (`currentRoute`) and hears when that changes (`onRouteChange`) to show the name.
 * react-native-track-player keeps playing through the move: the session is `playback` with the
 * long-form audio route sharing policy (set in `setupPlayer`), so the route is the session's, not
 * the player's.
 */
public class RenaissanceAirPlayModule: Module {
  private var routeObserver: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("RenaissanceAirPlay")

    Events("onRouteChange")

    Function("currentRoute") { () -> [String: String] in
      RenaissanceAirPlayModule.route()
    }

    /** `iPhone`, `iPad`, or `Mac` for the iPad app on a Mac: the name for the device's speaker. */
    Function("deviceName") { () -> String in
      if ProcessInfo.processInfo.isiOSAppOnMac { return "Mac" }
      return UIDevice.current.model
    }

    OnStartObserving {
      self.routeObserver = NotificationCenter.default.addObserver(
        forName: AVAudioSession.routeChangeNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        self?.sendEvent("onRouteChange", RenaissanceAirPlayModule.route())
      }
    }

    OnStopObserving {
      if let observer = self.routeObserver {
        NotificationCenter.default.removeObserver(observer)
      }
      self.routeObserver = nil
    }

    View(RoutePickerView.self) {
      Prop("tint") { (view: RoutePickerView, color: UIColor?) in
        view.picker.tintColor = color
      }
      Prop("activeTint") { (view: RoutePickerView, color: UIColor?) in
        view.picker.activeTintColor = color
      }
    }
  }

  static func route() -> [String: String] {
    guard let output = AVAudioSession.sharedInstance().currentRoute.outputs.first else {
      return ["portType": "", "portName": ""]
    }
    return ["portType": output.portType.rawValue, "portName": output.portName]
  }
}

/** The system AirPlay button filling the React view; music, so audio targets are listed first. */
public class RoutePickerView: ExpoView {
  let picker = AVRoutePickerView()

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    picker.prioritizesVideoDevices = false
    picker.backgroundColor = .clear
    addSubview(picker)
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    picker.frame = bounds
  }
}
