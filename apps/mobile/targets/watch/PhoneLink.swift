import Foundation
import WatchConnectivity

/**
 * WatchConnectivity on the watch (F54, ADR 0028). Presses go to the phone as messages, which wake the
 * phone app in the background if it is not open; states come back as messages, replies and the
 * application context the phone keeps up to date, so the last state is there when this app opens.
 */
final class PhoneLink: NSObject, WCSessionDelegate, PhoneChannel {
  weak var model: RemoteModel?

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
    onMain { model in
      model.setReachable(reachable)
      if !context.isEmpty { model.receive(context) }
    }
    requestState(session)
  }

  func sessionReachabilityDidChange(_ session: WCSession) {
    let reachable = session.isReachable
    onMain { $0.setReachable(reachable) }
    requestState(session)
  }

  func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
    onMain { $0.receive(applicationContext) }
  }

  func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    onMain { $0.receive(message) }
  }
}
