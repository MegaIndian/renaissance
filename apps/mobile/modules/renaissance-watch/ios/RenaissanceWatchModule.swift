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

    Events("onCommand", "onStatus", "onSendProgress", "onWatchLibrary", "onPlays")

    OnCreate { [weak self] in
      WatchLink.shared.onCommand = { message in
        self?.sendEvent("onCommand", message)
      }
      WatchLink.shared.onStatus = { status in
        self?.sendEvent("onStatus", status)
      }
      WatchLink.shared.onSendProgress = { progress in
        self?.sendEvent("onSendProgress", progress)
      }
      WatchLink.shared.onWatchLibrary = { summary in
        self?.sendEvent("onWatchLibrary", summary)
      }
      WatchLink.shared.onPlays = { plays in
        self?.sendEvent("onPlays", ["plays": plays])
      }
      WatchLink.shared.activate()
    }

    OnDestroy {
      WatchLink.shared.onCommand = nil
      WatchLink.shared.onStatus = nil
      WatchLink.shared.onSendProgress = nil
      WatchLink.shared.onWatchLibrary = nil
      WatchLink.shared.onPlays = nil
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

    // "Send to watch" (F55): the collection's list, the songs' server addresses (no token in them)
    // and the Authorization header, held in memory for the downloads only.
    Function("send") { (request: [String: Any]) -> Int in
      WatchLink.shared.send(request)
    }

    Function("cancelSends") {
      WatchLink.shared.cancelSends()
    }

    Function("sendProgress") { () -> [String: Any] in
      WatchLink.shared.sendProgress()
    }

    Function("watchLibrary") { () -> [String: Any]? in
      WatchLink.shared.watchLibrary()
    }

    Function("ackPlays") { (id: Double) in
      WatchLink.shared.ackPlays(Int64(id))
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
  var onSendProgress: (([String: Any]) -> Void)?
  var onWatchLibrary: (([String: Any]) -> Void)?
  var onPlays: (([[String: Any]]) -> Void)?

  private let queue = DispatchQueue(label: "com.megaindian.renaissance.watch")
  private var latest: [String: Any] = [:]
  private var artworkUrl: String?
  private var artwork: Data?
  private var lastPayload: NSDictionary?
  private var listening = false
  private var pending: [(received: Date, message: [String: Any])] = []
  /** The watch's own songs (F55): what it holds and how much room it has, as it last said. */
  private var library: [String: Any]?
  /** Plays from the watch that came before JavaScript listened. */
  private var pendingPlays: [[String: Any]] = []
  /** The highest watch play id the phone has reported to the server; sent in every state. */
  private var playsAck: Int64 = UserDefaults.standard.object(forKey: WatchLink.playsAckKey) as? Int64 ?? 0
  private static let playsAckKey = "renaissance.watch.playsAck"
  private lazy var sends: SendQueue = {
    let queue = SendQueue(downloader: Downloader(queue: self.queue), transfer: FileSender())
    queue.onProgress = { [weak self] progress in
      let value = progress.dictionary
      DispatchQueue.main.async { self?.onSendProgress?(value) }
    }
    return queue
  }()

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
    if playsAck > 0 { payload["playsAck"] = playsAck }
    return payload
  }

  // MARK: Send to watch (F55)

  /**
   * Send a collection's list and queue its songs: how many songs were added (0 when all of them are
   * already on their way or none is needed), or -1 when no watch app can be reached.
   */
  func send(_ request: [String: Any]) -> Int {
    guard let session, session.activationState == .activated, session.isPaired,
      session.isWatchAppInstalled,
      let collection = request["collection"] as? [String: Any],
      let songs = request["songs"] as? [[String: Any]]
    else { return -1 }
    let items: [SendItem] = songs.compactMap { song in
      guard let trackId = song["trackId"] as? String, !trackId.isEmpty,
        let address = song["url"] as? String, let url = URL(string: address),
        url.scheme == "https" || url.scheme == "http"
      else { return nil }
      var metadata: [String: String] = [:]
      for key in ["title", "artist", "album", "account"] {
        if let value = song[key] as? String { metadata[key] = value }
      }
      return SendItem(
        trackId: trackId, url: url, metadata: metadata,
        duration: (song["duration"] as? NSNumber)?.doubleValue ?? 0)
    }
    // The list goes first (it is small), also when every song is on the watch already, so the
    // collection shows there.
    let manifest: [String: Any] = ["v": 1, "kind": "collection", "collection": collection]
    session.transferUserInfo(manifest)
    guard !items.isEmpty, let authorization = request["authorization"] as? String,
      !authorization.isEmpty
    else { return 0 }
    // Each file also names its collection, in case it lands before the list.
    var flat: [String: String] = [:]
    for key in ["id", "kind", "title", "subtitle"] {
      if let value = collection[key] as? String {
        flat["collection" + key.prefix(1).uppercased() + key.dropFirst()] = value
      }
    }
    return queue.sync {
      self.sends.enqueue(
        items.map { item in
          var item = item
          item.metadata.merge(flat) { _, new in new }
          return item
        }, authorization: authorization)
    }
  }

  func cancelSends() {
    queue.async { self.sends.cancelAll() }
  }

  func sendProgress() -> [String: Any] {
    queue.sync { sends.progress.dictionary }
  }

  func watchLibrary() -> [String: Any]? {
    queue.sync { library }
  }

  /** JavaScript reported the watch's plays up to `id` to the server: tell the watch to drop them. */
  func ackPlays(_ id: Int64) {
    queue.async {
      guard id > self.playsAck else { return }
      self.playsAck = id
      UserDefaults.standard.set(id, forKey: WatchLink.playsAckKey)
      self.push(force: true)
    }
  }

  /** Files left over from a send the app did not see finish (it was ended meanwhile). */
  private func sweepSendFolder() {
    guard let session else { return }
    let inFlight = Set(session.outstandingFileTransfers.map { $0.file.fileURL.standardizedFileURL })
    let folder = FileSender.folder
    let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
    for name in names {
      let url = folder.appendingPathComponent(name).standardizedFileURL
      if !inFlight.contains(url) { try? FileManager.default.removeItem(at: url) }
    }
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
    let context = session.receivedApplicationContext
    queue.async {
      self.push(force: true)
      self.receiveLibrary(context)
      if self.sends.queued.isEmpty { self.sweepSendFolder() }
    }
    emitStatus()
  }

  /** The watch's library summary (its application context). Call on `queue`. */
  private func receiveLibrary(_ context: [String: Any]) {
    guard context["kind"] as? String == "library" else { return }
    library = context
    DispatchQueue.main.async { self.onWatchLibrary?(context) }
  }

  func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
    queue.async { self.receiveLibrary(applicationContext) }
  }

  /** The watch's plays, kept on the watch until `ackPlays`; JavaScript reports them. */
  func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any]) {
    guard userInfo["kind"] as? String == "plays", let plays = userInfo["plays"] as? [[String: Any]]
    else { return }
    queue.async {
      guard self.listening else {
        self.pendingPlays = Array((self.pendingPlays + plays).suffix(1_000))
        return
      }
      DispatchQueue.main.async { self.onPlays?(plays) }
    }
  }

  func session(
    _ session: WCSession, didFinish fileTransfer: WCSessionFileTransfer, error: Error?
  ) {
    guard let trackId = fileTransfer.file.metadata?["trackId"] as? String else { return }
    if let error {
      NSLog("[RenaissanceWatch] song not delivered: \(error.localizedDescription)")
    }
    queue.async { self.sends.transferFinished(trackId, error: error) }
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
      let plays = self.pendingPlays
      self.pendingPlays = []
      if !plays.isEmpty { DispatchQueue.main.async { self.onPlays?(plays) } }
    }
  }
}

/**
 * Downloads a song for the watch with the person's Authorization header. Ephemeral: no cache, no
 * cookies, nothing about the request kept on disk; the address carries no token (core's
 * `portableAudioUrl`), and errors are logged without the address.
 */
final class Downloader: SendDownloader {
  private let session: URLSession
  private let queue: DispatchQueue
  private var tasks: [URLSessionDownloadTask] = []

  init(queue: DispatchQueue) {
    self.queue = queue
    let configuration = URLSessionConfiguration.ephemeral
    configuration.urlCache = nil
    configuration.httpCookieStorage = nil
    configuration.timeoutIntervalForRequest = 60
    session = URLSession(configuration: configuration, delegate: SameOrigin(), delegateQueue: nil)
  }

  func download(
    _ item: SendItem, authorization: String,
    completion: @escaping (Result<(file: URL, ext: String, bytes: Int64), Error>) -> Void
  ) {
    var request = URLRequest(url: item.url)
    request.setValue(authorization, forHTTPHeaderField: "Authorization")
    let task = session.downloadTask(with: request) { [queue] location, response, error in
      // Moved before this returns: the system deletes `location` afterwards.
      let result: Result<(file: URL, ext: String, bytes: Int64), Error>
      if let error {
        NSLog("[RenaissanceWatch] song not downloaded: \((error as NSError).code)")
        result = .failure(error)
      } else if let location, let http = response as? HTTPURLResponse,
        (200..<300).contains(http.statusCode)
      {
        let ext = Downloader.ext(for: http.mimeType, suggested: http.suggestedFilename)
        let target = FileSender.folder.appendingPathComponent("\(UUID().uuidString).\(ext)")
        do {
          try FileManager.default.createDirectory(
            at: FileSender.folder, withIntermediateDirectories: true)
          try FileManager.default.moveItem(at: location, to: target)
          let size = try FileManager.default.attributesOfItem(atPath: target.path)[.size] as? NSNumber
          result = .success((target, ext, size?.int64Value ?? 0))
        } catch {
          result = .failure(error)
        }
      } else {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        NSLog("[RenaissanceWatch] song not downloaded: HTTP \(status)")
        result = .failure(URLError(.badServerResponse))
      }
      queue.async { completion(result) }
    }
    queue.async { self.tasks = self.tasks.filter { $0.state == .running } + [task] }
    task.resume()
  }

  func cancelAll() {
    for task in tasks { task.cancel() }
    tasks = []
  }

  /**
   * The file's type for the watch (AVPlayer goes by the extension): MP3 or AAC, the only kinds the
   * server was asked for. The name the server suggests wins over a MIME type it may label loosely.
   */
  static func ext(for mime: String?, suggested: String?) -> String {
    let named = (suggested as NSString?)?.pathExtension.lowercased() ?? ""
    if ["mp3", "m4a", "m4b", "aac", "mp4"].contains(named) { return named == "mp4" ? "m4a" : named }
    switch mime?.lowercased() {
    case "audio/mp4", "audio/x-m4a", "audio/m4a", "audio/x-m4b", "audio/mp4a-latm", "audio/aac",
      "audio/x-aac":
      return "m4a"
    default: return "mp3"
    }
  }
}

/**
 * The Authorization header must not follow a redirect to another server or down to plain http: a
 * redirect that changes the scheme, host or port is refused and the download fails.
 */
final class SameOrigin: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    let from = task.originalRequest?.url
    let to = request.url
    let same =
      from?.scheme?.lowercased() == to?.scheme?.lowercased()
      && from?.host?.lowercased() == to?.host?.lowercased() && from?.port == to?.port
    completionHandler(same ? request : nil)
  }
}

/** Hands downloaded files to WatchConnectivity, which delivers them in the background. */
final class FileSender: SendTransfer {
  /** Downloaded songs wait here until the watch has them. */
  static let folder: URL = {
    let caches =
      FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
      ?? FileManager.default.temporaryDirectory
    return caches.appendingPathComponent("WatchSend", isDirectory: true)
  }()

  func transfer(file: URL, metadata: [String: Any]) -> Bool {
    guard WCSession.isSupported(), WCSession.default.activationState == .activated else {
      return false
    }
    WCSession.default.transferFile(file, metadata: metadata)
    return true
  }

  func cancelAll() {
    guard WCSession.isSupported() else { return }
    for transfer in WCSession.default.outstandingFileTransfers
    where transfer.file.metadata?["kind"] as? String == "song" {
      transfer.cancel()
    }
  }

  func discard(_ file: URL) {
    try? FileManager.default.removeItem(at: file)
  }
}
