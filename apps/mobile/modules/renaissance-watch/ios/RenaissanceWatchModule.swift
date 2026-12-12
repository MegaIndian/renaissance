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

    OnCreate {
      WatchLink.shared.onCommand = { [weak self] message in
        self?.sendEvent("onCommand", message)
      }
      WatchLink.shared.onStatus = { [weak self] status in
        self?.sendEvent("onStatus", status)
      }
      WatchLink.shared.activate()
    }

    OnDestroy {
      WatchLink.shared.onCommand = nil
      WatchLink.shared.onStatus = nil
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
 * One WatchConnectivity session for the app. The latest state goes out as the application context,
 * so a watch app opened later finds it at once, and as a message while the watch app is open. The
 * artwork URL stays on the phone: the phone fetches a small square of it and the watch gets the
 * bytes, so the watch never needs the server's address or a token.
 */
final class WatchLink: NSObject, WCSessionDelegate {
  static let shared = WatchLink()

  /** The size the watch shows the artwork at, in pixels; a 120 px JPEG is a few kilobytes. */
  private static let artworkSide: CGFloat = 120

  var onCommand: (([String: Any]) -> Void)?
  var onStatus: (([String: Bool]) -> Void)?

  private let queue = DispatchQueue(label: "com.megaindian.renaissance.watch")
  private var latest: [String: Any] = [:]
  private var artworkUrl: String?
  private var artwork: Data?
  private var lastPayload: NSDictionary?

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
    lastPayload = dictionary
    do {
      try session.updateApplicationContext(payload)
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
      guard let self, let data, let image = UIImage(data: data) else { return }
      let side = WatchLink.artworkSide
      let format = UIGraphicsImageRendererFormat()
      format.scale = 1
      let renderer = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format)
      let square = renderer.jpegData(withCompressionQuality: 0.7) { _ in
        image.draw(in: CGRect(x: 0, y: 0, width: side, height: side))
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
    DispatchQueue.main.async { self.onCommand?(message) }
  }
}
