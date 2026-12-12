import ExpoModulesCore
import UIKit
import WatchConnectivity

/**
 * The phone's bridge to the Apple Watch remote (F54, ADR 0028). JavaScript hands over the player's
 * state (`setState`) and hears the watch's presses (`onCommand`) and whether a watch is there
 * (`onStatus`, `status`). The WatchConnectivity work is in `WatchLink`, which keeps running while the
 * app plays in the background.
 */
public class RenaissanceWatchModule: Module {
  public func definition() -> ModuleDefinition {
    Name("RenaissanceWatch")

    Events("onCommand", "onStatus")

    OnCreate { [weak self] in
      WatchLink.shared.onCommand = { message in
        self?.sendEvent("onCommand", message)
      }
      WatchLink.shared.onStatus = { status in
        self?.sendEvent("onStatus", status)
      }
      WatchLink.shared.activate()
    }

    OnDestroy {
      WatchLink.shared.onCommand = nil
      WatchLink.shared.onStatus = nil
    }

    // Presses that came before JavaScript listened (a press that woke the app) are handed over now.
    OnStartObserving {
      WatchLink.shared.setListening(true)
    }

    OnStopObserving {
      WatchLink.shared.setListening(false)
    }

    Function("setState") { (state: [String: Any]) in
      WatchLink.shared.setState(state)
    }

    Function("status") { () -> [String: Bool] in
      WatchLink.shared.status()
    }
  }
}

/**
 * Starts the WatchConnectivity session at launch, before JavaScript runs, so a press that wakes the
 * app in the background is received and kept for the bridge (`WatchLink.setListening`).
 */
public class RenaissanceWatchAppDelegate: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    WatchLink.shared.activate()
    return true
  }
}

/**
 * One WatchConnectivity session for the app. The latest state goes out as the application context,
 * so a watch app opened later finds it at once, and as a message while the watch app is open. The
 * artwork URL stays on the phone: the phone fetches a small square of it and the watch gets the
 * bytes, so the watch never needs the server's address or a token.
 */
final class WatchLink: NSObject, WCSessionDelegate {
  static let shared = WatchLink()

  /** The size the watch shows the artwork at, in pixels; a 120 px JPEG is a few kilobytes. */
  private static let artworkSide: CGFloat = 120
  /** Presses kept for JavaScript while it starts; older ones are dropped, the person has moved on. */
  private static let pendingLimit = 8
  private static let pendingLifetime: TimeInterval = 30

  var onCommand: (([String: Any]) -> Void)?
  var onStatus: (([String: Bool]) -> Void)?

  private let queue = DispatchQueue(label: "com.megaindian.renaissance.watch")
  private var latest: [String: Any] = [:]
  private var artworkUrl: String?
  private var artwork: Data?
  private var lastPayload: NSDictionary?
  private var listening = false
  private var pending: [(received: Date, message: [String: Any])] = []

  private var session: WCSession? {
    WCSession.isSupported() ? WCSession.default : nil
  }

  func activate() {
    guard let session else { return }
    if session.delegate == nil { session.delegate = self }
    if session.activationState != .activated { session.activate() }
  }

  func status() -> [String: Bool] {
    guard let session else {
      return ["supported": false, "paired": false, "installed": false, "reachable": false]
    }
    let active = session.activationState == .activated
    return [
      "supported": true,
      "paired": active && session.isPaired,
      "installed": active && session.isWatchAppInstalled,
      "reachable": active && session.isReachable,
    ]
  }

  func setState(_ state: [String: Any]) {
    queue.async {
      self.latest = state.filter { !($0.value is NSNull) }
      let url = self.latest["artworkUrl"] as? String
      if url != self.artworkUrl {
        self.artworkUrl = url
        self.artwork = nil
        if let url { self.fetchArtwork(url) }
      }
      self.push()
    }
  }

  /** The state as the watch reads it: no URL, the artwork as bytes. Call on `queue`. */
  private func payload() -> [String: Any] {
    var payload = latest
    payload.removeValue(forKey: "artworkUrl")
    if let artwork { payload["artwork"] = artwork }
    return payload
  }

  /** Send the state if it changed and a watch app is there to read it. Call on `queue`. */
  private func push(force: Bool = false) {
    guard let session, session.activationState == .activated, session.isPaired,
      session.isWatchAppInstalled, !latest.isEmpty
    else { return }
    let payload = payload()
    let dictionary = payload as NSDictionary
    if !force, let lastPayload, lastPayload.isEqual(to: payload) { return }
    do {
      try session.updateApplicationContext(payload)
      // Only a saved state counts as sent, so the same state is tried again after a failure.
      lastPayload = dictionary
    } catch {
      NSLog("[RenaissanceWatch] application context not sent: \(error.localizedDescription)")
    }
    if session.isReachable {
      session.sendMessage(payload, replyHandler: nil) { error in
        NSLog("[RenaissanceWatch] message not sent: \(error.localizedDescription)")
      }
    }
  }

  private func fetchArtwork(_ url: String) {
    guard let target = URL(string: url) else { return }
    URLSession.shared.dataTask(with: target) { [weak self] data, _, _ in
      guard let self else { return }
      guard let data, let image = UIImage(data: data) else {
        // Forget the URL so the next state for the same song tries again.
        self.queue.async { if self.artworkUrl == url { self.artworkUrl = nil } }
        return
      }
      let side = WatchLink.artworkSide
      let format = UIGraphicsImageRendererFormat()
      format.scale = 1
      let renderer = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format)
      let square = renderer.jpegData(withCompressionQuality: 0.7) { _ in
        // Aspect fill, centred: a wide or tall image is cropped, not squashed.
        let scale = max(side / image.size.width, side / image.size.height)
        let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        image.draw(
          in: CGRect(
            x: (side - size.width) / 2, y: (side - size.height) / 2, width: size.width,
            height: size.height))
      }
      self.queue.async {
        guard self.artworkUrl == url else { return }
        self.artwork = square
        self.push()
      }
    }.resume()
  }

  private func emitStatus() {
    let status = status()
    DispatchQueue.main.async { self.onStatus?(status) }
  }

  // MARK: WCSessionDelegate

  func session(
    _ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState,
    error: Error?
  ) {
    if let error { NSLog("[RenaissanceWatch] activation failed: \(error.localizedDescription)") }
    queue.async { self.push(force: true) }
    emitStatus()
  }

  func sessionDidBecomeInactive(_ session: WCSession) {}

  /** The person switched to another watch: start again with that one. */
  func sessionDidDeactivate(_ session: WCSession) {
    session.activate()
  }

  func sessionReachabilityDidChange(_ session: WCSession) {
    if session.isReachable { queue.async { self.push(force: true) } }
    emitStatus()
  }

  func sessionWatchStateDidChange(_ session: WCSession) {
    queue.async { self.push(force: true) }
    emitStatus()
  }

  func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    receive(message)
  }

  func session(
    _ session: WCSession, didReceiveMessage message: [String: Any],
    replyHandler: @escaping ([String: Any]) -> Void
  ) {
    // The watch app asks for the state when it opens; the phone answers without waking JavaScript.
    if message["command"] as? String == "state" {
      queue.async { replyHandler(self.payload()) }
      return
    }
    receive(message)
    replyHandler(["ok": true])
  }

  private func receive(_ message: [String: Any]) {
    holdAwake()
    queue.async {
      guard self.listening else {
        self.pending.append((Date(), message))
        if self.pending.count > WatchLink.pendingLimit { self.pending.removeFirst() }
        return
      }
      DispatchQueue.main.async { self.onCommand?(message) }
    }
  }

  /**
   * A press can wake a suspended app (paused, in the background): ask iOS for a few seconds so
   * JavaScript runs the press and sends the state back before the app is suspended again.
   */
  private func holdAwake() {
    DispatchQueue.main.async {
      var task = UIBackgroundTaskIdentifier.invalid
      let end = {
        guard task != .invalid else { return }
        UIApplication.shared.endBackgroundTask(task)
        task = .invalid
      }
      task = UIApplication.shared.beginBackgroundTask(withName: "RenaissanceWatchPress", expirationHandler: end)
      DispatchQueue.main.asyncAfter(deadline: .now() + 10, execute: end)
    }
  }

  func setListening(_ value: Bool) {
    queue.async {
      self.listening = value
      guard value else { return }
      let fresh = self.pending.filter { -$0.received.timeIntervalSinceNow < WatchLink.pendingLifetime }
      self.pending = []
      for item in fresh {
        DispatchQueue.main.async { self.onCommand?(item.message) }
      }
    }
  }
}
