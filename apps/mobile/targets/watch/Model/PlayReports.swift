import Foundation

/**
 * Plays on the watch, kept until the phone says it told Jellyfin (F55, ADR 0040). The watch may be
 * away from the phone (a run without it): plays wait here, on disk, and go to the phone when it is
 * back. The phone answers with the highest id it has handled (`playsAck` in its state), and only then
 * are they dropped, so a play lost on the way is sent again.
 */
struct PlayReport: Codable, Equatable {
  /** Rising; the time in ms when it was recorded, kept above the last one. */
  var id: Int64
  var trackId: String
  var playedAt: Date
  /** The phone's opaque id for the account that sent the song; reported only for that account. */
  var account: String

  var message: [String: Any] {
    [
      "id": id, "trackId": trackId, "playedAt": Int64(playedAt.timeIntervalSince1970 * 1000),
      "account": account,
    ]
  }
}

/** Where the queue is saved; UserDefaults on the watch, memory in tests. */
protocol ReportStore: AnyObject {
  func load() -> Data?
  func save(_ data: Data)
}

@MainActor
final class PlayReportQueue {
  /** Kept at most; the oldest go first (months of plays away from the phone). */
  nonisolated static let limit = 1_000
  /** A batch with no answer is sent again after this long. */
  nonisolated static let resendAfter: TimeInterval = 120

  private(set) var pending: [PlayReport]
  private let store: ReportStore
  private let now: () -> Date
  private var lastId: Int64
  private var sentAt: Date?
  private var sentUpTo: Int64 = 0

  init(store: ReportStore, now: @escaping () -> Date = Date.init) {
    self.store = store
    self.now = now
    pending = store.load().flatMap { try? JSONDecoder().decode([PlayReport].self, from: $0) } ?? []
    lastId = pending.last?.id ?? 0
  }

  func record(trackId: String, account: String, at date: Date) {
    lastId = max(lastId + 1, Int64(date.timeIntervalSince1970 * 1000))
    pending.append(PlayReport(id: lastId, trackId: trackId, playedAt: date, account: account))
    if pending.count > Self.limit { pending.removeFirst(pending.count - Self.limit) }
    save()
  }

  /** The phone handled every play up to `id`. */
  func acknowledge(upTo id: Int64) {
    let before = pending.count
    pending.removeAll { $0.id <= id }
    if sentUpTo <= id { sentAt = nil }
    if pending.count != before { save() }
  }

  /**
   * The plays to send now: every pending one when some were never sent or the last batch has had no
   * answer for `resendAfter`; nil when there is nothing to send yet.
   */
  func batch() -> [PlayReport]? {
    guard let newest = pending.last else { return nil }
    let unanswered = sentAt.map { now().timeIntervalSince($0) >= Self.resendAfter } ?? true
    guard newest.id > sentUpTo || unanswered else { return nil }
    sentAt = now()
    sentUpTo = newest.id
    return pending
  }

  /** The batch did not leave the watch: try again at the next chance. */
  func sendFailed() {
    sentAt = nil
    sentUpTo = 0
  }

  private func save() {
    if let data = try? JSONEncoder().encode(pending) { store.save(data) }
  }
}

/**
 * When a song on the watch counts as played: it reached the end, or it played for half its length
 * or four minutes, whichever is less (the scrobbling rule). Once per playback of the song.
 */
struct ListenTracker: Equatable {
  static let cap: TimeInterval = 240

  private(set) var trackId: String?
  private(set) var listened: TimeInterval = 0
  private(set) var counted = false
  private var duration: TimeInterval = 0

  mutating func start(trackId: String, duration: TimeInterval) {
    self.trackId = trackId
    self.duration = duration
    listened = 0
    counted = false
  }

  /**
   * `seconds` more were heard (time playing, not a seek). True once, when the song counts.
   */
  mutating func heard(_ seconds: TimeInterval) -> Bool {
    guard trackId != nil, !counted, seconds > 0 else { return false }
    listened += seconds
    let needed = duration > 0 ? min(duration / 2, Self.cap) : Self.cap
    guard listened >= needed else { return false }
    counted = true
    return true
  }

  /** The song played to its end. True if it had not counted yet. */
  mutating func finished() -> Bool {
    guard trackId != nil, !counted else { return false }
    counted = true
    return true
  }
}

/** The order songs play in on the watch: a collection from a song, then on to its end. */
struct LocalQueue: Equatable {
  private(set) var trackIds: [String] = []
  private(set) var index = 0

  var current: String? { trackIds.indices.contains(index) ? trackIds[index] : nil }
  var hasNext: Bool { index + 1 < trackIds.count }

  init(trackIds: [String] = [], start: Int = 0) {
    self.trackIds = trackIds
    index = trackIds.isEmpty ? 0 : min(max(0, start), trackIds.count - 1)
  }

  /** The next song, or nil at the end (playback stops). */
  mutating func next() -> String? {
    guard hasNext else { return nil }
    index += 1
    return current
  }

  /**
   * Previous: back to the start of this song when more than three seconds in or at the first song,
   * otherwise the song before. Returns whether the song changed.
   */
  mutating func previous(position: TimeInterval) -> Bool {
    guard position <= 3, index > 0 else { return false }
    index -= 1
    return true
  }

  /** A song was removed from the watch: drop it; the queue keeps its place. */
  mutating func remove(_ removed: Set<String>) {
    let currentId = current
    trackIds.removeAll { removed.contains($0) }
    if let currentId, let at = trackIds.firstIndex(of: currentId) {
      index = at
    } else {
      index = min(index, max(0, trackIds.count - 1))
    }
  }
}
