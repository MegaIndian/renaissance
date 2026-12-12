import Combine
import Foundation

/**
 * The watch remote's state and presses (F54, ADR 0028), without WatchKit or WatchConnectivity so it
 * builds and is tested on the Mac too (`apps/mobile/watch-tests`). The phone's copy of the messages
 * is `apps/mobile/src/lib/watch-protocol.ts`; both read the fixtures in `watch-tests`.
 */

/** One press for the phone. Play and pause are separate and a like names its song (see the phone). */
enum RemoteCommand: Equatable {
  case play
  case pause
  case next
  case previous
  case volume(Double)
  case like(trackId: String, liked: Bool)

  static let version = 1

  /** The message for the phone; `id` rises with every press (the phone echoes it as `ack`). */
  func message(id: Int64) -> [String: Any] {
    var message: [String: Any] = ["v": Self.version, "id": id]
    switch self {
    case .play: message["command"] = "play"
    case .pause: message["command"] = "pause"
    case .next: message["command"] = "next"
    case .previous: message["command"] = "previous"
    case .volume(let value):
      message["command"] = "volume"
      message["value"] = value
    case .like(let trackId, let liked):
      message["command"] = "like"
      message["trackId"] = trackId
      message["value"] = liked
    }
    return message
  }

  /** The request for the current state, answered by the phone's native side. */
  static let stateRequest: [String: Any] = ["v": version, "command": "state"]
}

/** What the phone says is playing. */
struct NowPlaying: Equatable {
  var trackId: String
  var title: String
  var artist: String
  /** Seconds into the song at `at`. */
  var position: Double
  var duration: Double
  var at: Date
  var playing: Bool
  /** Playing, but the phone is waiting for audio: the clock stands still. */
  var buffering: Bool
  var volume: Double
  var liked: Bool
  var hasPrevious: Bool
  var hasNext: Bool
  var artwork: Data?

  /** Nil for a message with nothing playing (no song id). */
  init?(message: [String: Any]) {
    guard let trackId = message["trackId"] as? String, !trackId.isEmpty else { return nil }
    self.trackId = trackId
    title = message["title"] as? String ?? ""
    artist = message["artist"] as? String ?? ""
    position = Self.number(message["position"])
    duration = Self.number(message["duration"])
    at = Date(timeIntervalSince1970: Self.number(message["at"]) / 1000)
    playing = message["playing"] as? Bool ?? false
    buffering = message["buffering"] as? Bool ?? false
    volume = min(1, max(0, Self.number(message["volume"], default: 1)))
    liked = message["liked"] as? Bool ?? false
    hasPrevious = message["hasPrevious"] as? Bool ?? false
    hasNext = message["hasNext"] as? Bool ?? false
    artwork = message["artwork"] as? Data
  }

  private static func number(_ value: Any?, default fallback: Double = 0) -> Double {
    guard let value = value as? NSNumber else { return fallback }
    let number = value.doubleValue
    return number.isFinite ? number : fallback
  }

  /** Where the song is at `date`: counted on from the phone's reading while it plays. */
  func position(at date: Date) -> Double {
    guard playing, !buffering else { return position }
    let moved = position + max(0, date.timeIntervalSince(at))
    return duration > 0 ? min(duration, moved) : moved
  }

  /** 0 to 1 through the song at `date`; 0 while the length is not known. */
  func progress(at date: Date) -> Double {
    guard duration > 0 else { return 0 }
    return min(1, max(0, position(at: date) / duration))
  }
}

/** The way to the phone. On the watch it is WatchConnectivity (`PhoneLink`); in tests, a recorder. */
protocol PhoneChannel: AnyObject {
  var isReachable: Bool { get }
  func send(_ message: [String: Any])
  /** Ask the phone for its state now; the answer comes back through `RemoteModel.receive`. */
  func requestState()
}

@MainActor
final class RemoteModel: ObservableObject {
  /** How often a turn of the Digital Crown sends the volume, at most. */
  static let volumeInterval: TimeInterval = 0.15
  /**
   * How long a state older than the last press (its `ack` is behind) is ignored; after that the
   * press is taken as lost and the phone's word stands again.
   */
  static let pressTimeout: TimeInterval = 30

  /** The song, or nil when nothing is playing or the phone has not said yet (`heardFromPhone`). */
  @Published private(set) var nowPlaying: NowPlaying?
  /** The phone has sent a state since the app opened (or one was waiting for it). */
  @Published private(set) var heardFromPhone = false
  @Published private(set) var reachable: Bool
  /** A press could not reach the phone; cleared by the next state from it. */
  @Published private(set) var phoneDidNotAnswer = false
  /** The player volume, 0 to 1, as the crown last set it or the phone last said. */
  @Published private(set) var volume: Double = 1

  private let channel: PhoneChannel
  private let now: () -> Date
  private let schedule: (TimeInterval, @escaping @MainActor () -> Void) -> Void
  private var lastVolumeSent = Date.distantPast
  private var pendingVolume: Double?
  private var flushScheduled = false
  private var lastPressId: Int64 = 0
  private var stateCheckScheduled = false
  /** The last state the phone confirmed, and whether a press since then has had no answer yet. */
  private var confirmed: NowPlaying?
  private var awaitingPhone = false
  private var lastPressAt = Date.distantPast

  init(
    channel: PhoneChannel,
    now: @escaping () -> Date = Date.init,
    schedule: @escaping (TimeInterval, @escaping @MainActor () -> Void) -> Void = { delay, work in
      Task { @MainActor in
        try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
        work()
      }
    }
  ) {
    self.channel = channel
    self.now = now
    self.schedule = schedule
    reachable = channel.isReachable
  }

  /** A state from the phone (message, reply or application context); other shapes are ignored. */
  func receive(_ message: [String: Any]) {
    guard (message["v"] as? NSNumber)?.intValue == RemoteCommand.version,
      message["command"] == nil
    else { return }
    heardFromPhone = true
    phoneDidNotAnswer = false
    // 64-bit: an id is a time in ms, which `intValue` (32-bit) would cut short.
    let ack = (message["ack"] as? NSNumber)?.int64Value ?? 0
    if awaitingPhone, ack < lastPressId, now().timeIntervalSince(lastPressAt) < Self.pressTimeout {
      // Taken before the last press landed: showing it would undo what the person just did. The
      // phone sends a state once it applies the press; `pressTimedOut` covers one that never comes.
      return
    }
    var next = NowPlaying(message: message)
    confirmed = next
    awaitingPhone = false
    if pendingVolume != nil {
      next?.volume = volume
    } else if let next {
      volume = next.volume
    }
    nowPlaying = next
  }

  /**
   * No state has answered the last press in `pressTimeout`: it was lost, or the phone app could not
   * act on it. Show what the phone last confirmed, say it did not answer, and ask for its state.
   */
  func pressTimedOut() {
    guard awaitingPhone else { return }
    // A later press restarted the wait: check again when its time is up.
    let waited = now().timeIntervalSince(lastPressAt)
    if waited < Self.pressTimeout {
      stateCheckScheduled = true
      schedule(Self.pressTimeout - waited) { [weak self] in
        guard let self else { return }
        self.stateCheckScheduled = false
        self.pressTimedOut()
      }
      return
    }
    awaitingPhone = false
    if var shown = confirmed {
      shown.volume = volume
      nowPlaying = shown
    }
    phoneDidNotAnswer = true
    channel.requestState()
  }

  func setReachable(_ value: Bool) {
    reachable = value
  }

  /** A press did not reach the phone: show the phone's last word again and take its next one. */
  func sendFailed() {
    phoneDidNotAnswer = true
    awaitingPhone = false
    pendingVolume = nil
    if let confirmed {
      nowPlaying = confirmed
      volume = confirmed.volume
    }
  }

  func togglePlay() {
    guard var current = nowPlaying else { return }
    guard send(current.playing ? .pause : .play) else { return }
    let date = now()
    current.position = current.position(at: date)
    current.at = date
    current.playing.toggle()
    current.buffering = false
    nowPlaying = current
  }

  func next() {
    guard nowPlaying?.hasNext == true else { return }
    send(.next)
  }

  func previous() {
    guard nowPlaying?.hasPrevious == true else { return }
    send(.previous)
  }

  func toggleLike() {
    guard var current = nowPlaying else { return }
    guard send(.like(trackId: current.trackId, liked: !current.liked)) else { return }
    current.liked.toggle()
    nowPlaying = current
  }

  /** The crown moved to `value`. Sends at once, then at most every `volumeInterval`, last one kept. */
  func crownChanged(to value: Double) {
    let clamped = min(1, max(0, value))
    guard nowPlaying != nil, abs(clamped - volume) > 0.0005 else { return }
    volume = clamped
    nowPlaying?.volume = clamped
    let date = now()
    if date.timeIntervalSince(lastVolumeSent) >= Self.volumeInterval {
      sendVolume(clamped, at: date)
      return
    }
    pendingVolume = clamped
    if !flushScheduled {
      flushScheduled = true
      schedule(Self.volumeInterval) { [weak self] in self?.flushVolume() }
    }
  }

  func flushVolume() {
    flushScheduled = false
    guard let pending = pendingVolume else { return }
    sendVolume(pending, at: now())
  }

  private func sendVolume(_ value: Double, at date: Date) {
    pendingVolume = nil
    lastVolumeSent = date
    send(.volume(value))
  }

  /** Sends when the phone can hear; otherwise says so and changes nothing on the screen. */
  @discardableResult
  private func send(_ command: RemoteCommand) -> Bool {
    reachable = channel.isReachable
    guard reachable else {
      phoneDidNotAnswer = true
      return false
    }
    let date = now()
    // The time in ms, kept rising, so ids also rise across launches of the watch app.
    lastPressId = max(lastPressId + 1, Int64(date.timeIntervalSince1970 * 1000))
    lastPressAt = date
    awaitingPhone = true
    if !stateCheckScheduled {
      stateCheckScheduled = true
      schedule(Self.pressTimeout) { [weak self] in
        guard let self else { return }
        self.stateCheckScheduled = false
        self.pressTimedOut()
      }
    }
    channel.send(command.message(id: lastPressId))
    return true
  }
}
