import Foundation
import WatchConnectivity

/**
 * WatchConnectivity on the watch (F54, ADR 0028). Presses go to the phone as messages, which wake the
 * phone app in the background if it is not open; states come back as messages, replies and the
 * application context the phone keeps up to date, so the last state is there when this app opens.
 *
 * Songs for the watch (F55, ADR 0040) come as files with their description and as lists (user info);
 * the watch answers with its library summary (its application context) and its plays (user info),
 * which wait on the watch until the phone's state says it reported them (`playsAck`).
 */
final class PhoneLink: NSObject, WCSessionDelegate, PhoneChannel {
  weak var model: RemoteModel?
  weak var library: WatchLibrary?
  weak var reports: PlayReportQueue?

  var isReachable: Bool {
    let session = WCSession.default
    return session.activationState == .activated && session.isReachable
  }

  func start() {
    guard WCSession.isSupported() else { return }
    WCSession.default.delegate = self
    WCSession.default.activate()
  }

  func send(_ message: [String: Any]) {
    WCSession.default.sendMessage(
      message,
      replyHandler: { _ in },
      errorHandler: { [weak self] error in
        NSLog("[RenaissanceWatch] press not delivered: \(error.localizedDescription)")
        self?.onMain { $0.sendFailed() }
      })
  }

  func requestState() {
    requestState(WCSession.default)
  }

  /** Ask the phone for the state now (the application context can be a few seconds old). */
  private func requestState(_ session: WCSession) {
    guard session.activationState == .activated, session.isReachable else { return }
    session.sendMessage(
      RemoteCommand.stateRequest,
      replyHandler: { [weak self] reply in self?.onMain { $0.receive(reply) } },
      errorHandler: { error in
        NSLog("[RenaissanceWatch] state not received: \(error.localizedDescription)")
      })
  }

  /** Tell the phone what the watch holds and how much room is left. */
  @MainActor
  func publishLibrary() {
    guard WCSession.isSupported(), WCSession.default.activationState == .activated,
      let summary = library?.summary()
    else { return }
    do {
      try WCSession.default.updateApplicationContext(summary)
    } catch {
      NSLog("[RenaissanceWatch] library summary not sent: \(error.localizedDescription)")
    }
  }

  /**
   * Send the plays waiting for the phone. One batch at a time: a batch still waiting in
   * WatchConnectivity's queue is replaced by the new one, which holds every pending play.
   */
  @MainActor
  func sendPlays() {
    let session = WCSession.default
    guard WCSession.isSupported(), session.activationState == .activated,
      let batch = reports?.batch()
    else { return }
    for transfer in session.outstandingUserInfoTransfers
    where transfer.userInfo["kind"] as? String == "plays" {
      transfer.cancel()
    }
    session.transferUserInfo([
      "v": RemoteCommand.version, "kind": "plays", "plays": batch.map(\.message),
    ])
  }

  /** The phone's state may say which plays it reported. */
  private func readAck(_ message: [String: Any]) {
    guard let ack = (message["playsAck"] as? NSNumber)?.int64Value, ack > 0 else { return }
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated { self?.reports?.acknowledge(upTo: ack) }
    }
  }

  private func onMain(_ work: @escaping @MainActor (RemoteModel) -> Void) {
    DispatchQueue.main.async { [weak self] in
      guard let model = self?.model else { return }
      MainActor.assumeIsolated { work(model) }
    }
  }

  // MARK: WCSessionDelegate

  func session(
    _ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState,
    error: Error?
  ) {
    if let error { NSLog("[RenaissanceWatch] activation failed: \(error.localizedDescription)") }
    let context = session.receivedApplicationContext
    let reachable = activationState == .activated && session.isReachable
    readAck(context)
    onMain { model in
      model.setReachable(reachable)
      if !context.isEmpty { model.receive(context) }
    }
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        self?.publishLibrary()
        self?.sendPlays()
      }
    }
    requestState(session)
  }

  func sessionReachabilityDidChange(_ session: WCSession) {
    let reachable = session.isReachable
    onMain { $0.setReachable(reachable) }
    if reachable {
      DispatchQueue.main.async { [weak self] in
        MainActor.assumeIsolated { self?.sendPlays() }
      }
    }
    requestState(session)
  }

  func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
    readAck(applicationContext)
    onMain { $0.receive(applicationContext) }
  }

  func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    readAck(message)
    onMain { $0.receive(message) }
  }

  /** A collection's list from "Send to watch". */
  func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any]) {
    guard userInfo["kind"] as? String == "collection" else { return }
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        self?.library?.receiveManifest(userInfo)
        self?.publishLibrary()
      }
    }
  }

  /**
   * A song file. WatchConnectivity deletes it when this returns, so it is moved to a staging name
   * here, then into the library on the main actor.
   */
  func session(_ session: WCSession, didReceive file: WCSessionFile) {
    let staged = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    do {
      try FileManager.default.moveItem(at: file.fileURL, to: staged)
    } catch {
      NSLog("[RenaissanceWatch] song not kept: \(error.localizedDescription)")
      return
    }
    let metadata = file.metadata ?? [:]
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self, let library = self.library else {
          try? FileManager.default.removeItem(at: staged)
          return
        }
        let result = library.receiveFile(at: staged, metadata: metadata)
        if result != .added { NSLog("[RenaissanceWatch] song not added: \(result)") }
        self.publishLibrary()
      }
    }
  }
}
