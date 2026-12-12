import Foundation

/**
 * "Send to watch" on the phone (F55, ADR 0040): each song is downloaded from the server by the phone,
 * one at a time, then handed to WatchConnectivity (`transferFile`), which delivers it when the watch
 * is in reach, also with the app in the background. The token stays on the phone: it is held here in
 * memory for the downloads in flight only, never written down and never sent to the watch.
 *
 * No UIKit or WatchConnectivity here, so the package in `watch-tests` runs it on the Mac. Not thread
 * safe: the bridge calls it on one serial queue.
 */

/** One song to send. */
struct SendItem: Equatable {
  var trackId: String
  /** The server's address for a watch-sized copy, without the token (see `authorization`). */
  var url: URL
  /** What the watch keeps with the file (title, artist, collection); plain property-list values. */
  var metadata: [String: String]
  var duration: Double
}

/** Downloads one song; the file is the caller's to move or delete. */
protocol SendDownloader: AnyObject {
  func download(
    _ item: SendItem, authorization: String,
    completion: @escaping (Result<(file: URL, ext: String, bytes: Int64), Error>) -> Void)
  func cancelAll()
}

/** Hands a downloaded file to the watch; `SendQueue.transferFinished` is called when it lands. */
protocol SendTransfer: AnyObject {
  /** False when the file could not be handed over (no active session): the song counts as failed. */
  func transfer(file: URL, metadata: [String: Any]) -> Bool
  func cancelAll()
  func discard(_ file: URL)
}

struct SendProgress: Equatable {
  /** Songs in this round of sending (reset once everything is done or cancelled). */
  var total = 0
  var sent = 0
  var failed = 0
  var active: Bool { sent + failed < total }

  var dictionary: [String: Any] { ["total": total, "sent": sent, "failed": failed] }
}

final class SendQueue {
  /** Tries per song (download and transfer together) before it counts as failed. */
  static let attempts = 3

  private enum Stage: Equatable {
    case waiting
    case downloading
    case transferring(URL)
  }

  private struct Entry {
    var item: SendItem
    var stage: Stage
    var tries: Int
    /** What goes with the file, once it is downloaded. */
    var metadata: [String: Any] = [:]
  }

  private let downloader: SendDownloader
  private let transfer: SendTransfer
  private var entries: [Entry] = []
  private var authorization: String?
  private(set) var progress = SendProgress()
  /** Called after every change of `progress`. */
  var onProgress: ((SendProgress) -> Void)?

  init(downloader: SendDownloader, transfer: SendTransfer) {
    self.downloader = downloader
    self.transfer = transfer
  }

  /** The songs being worked on, in order. */
  var queued: [String] { entries.map(\.item.trackId) }
  /** Whether the token is still held (only while a song is queued or downloading). */
  var holdsToken: Bool { authorization != nil }

  /**
   * Add songs; one already queued is not added twice. The newest token replaces the held one (the
   * person may have signed in again). Returns how many were added.
   */
  @discardableResult
  func enqueue(_ items: [SendItem], authorization: String) -> Int {
    guard !authorization.isEmpty else { return 0 }
    if !progress.active { progress = SendProgress() }
    var added = 0
    for item in items where !entries.contains(where: { $0.item.trackId == item.trackId }) {
      entries.append(Entry(item: item, stage: .waiting, tries: 0))
      added += 1
    }
    guard added > 0 else { return 0 }
    self.authorization = authorization
    progress.total += added
    changed()
    pump()
    return added
  }

  /** Stop: queued songs are dropped, downloads and transfers in flight are cancelled. */
  func cancelAll() {
    downloader.cancelAll()
    transfer.cancelAll()
    for entry in entries {
      if case .transferring(let file) = entry.stage { transfer.discard(file) }
    }
    entries = []
    authorization = nil
    progress = SendProgress()
    changed()
  }

  /** The download for `trackId` ended (called by the downloader's completion, on the queue). */
  func downloadFinished(
    _ trackId: String, result: Result<(file: URL, ext: String, bytes: Int64), Error>
  ) {
    guard let at = entries.firstIndex(where: { $0.item.trackId == trackId }),
      entries[at].stage == .downloading
    else {
      // Cancelled meanwhile: the file is not wanted.
      if case .success(let done) = result { transfer.discard(done.file) }
      return
    }
    switch result {
    case .success(let done):
      entries[at].stage = .transferring(done.file)
      var metadata: [String: Any] = entries[at].item.metadata
      metadata["v"] = 1
      metadata["kind"] = "song"
      metadata["trackId"] = trackId
      metadata["duration"] = entries[at].item.duration
      metadata["ext"] = done.ext
      metadata["bytes"] = done.bytes
      entries[at].metadata = metadata
      if !transfer.transfer(file: done.file, metadata: metadata) {
        transfer.discard(done.file)
        entries.remove(at: at)
        progress.failed += 1
        changed()
      }
    case .failure:
      retryOrFail(at)
    }
    releaseTokenIfDone()
    pump()
  }

  /** WatchConnectivity finished a file: delivered (`error` nil) or not. */
  func transferFinished(_ trackId: String, error: Error?) {
    guard let at = entries.firstIndex(where: { $0.item.trackId == trackId }),
      case .transferring(let file) = entries[at].stage
    else { return }
    if error == nil {
      transfer.discard(file)
      entries.remove(at: at)
      progress.sent += 1
      changed()
    } else {
      // The file is still here: send it again rather than download it again (the token may be gone).
      entries[at].tries += 1
      if entries[at].tries >= Self.attempts {
        transfer.discard(file)
        entries.remove(at: at)
        progress.failed += 1
        changed()
      } else if !transfer.transfer(file: file, metadata: entries[at].metadata) {
        transfer.discard(file)
        entries.remove(at: at)
        progress.failed += 1
        changed()
      }
    }
    releaseTokenIfDone()
    pump()
  }

  /** The person signed out: nothing more may be downloaded with the old token. */
  func signedOut() {
    cancelAll()
  }

  private func retryOrFail(_ at: Int) {
    entries[at].tries += 1
    if entries[at].tries >= Self.attempts {
      entries.remove(at: at)
      progress.failed += 1
      changed()
    } else {
      // To the back, so one bad song does not hold up the rest.
      var entry = entries.remove(at: at)
      entry.stage = .waiting
      entries.append(entry)
    }
  }

  /** One download at a time; WatchConnectivity queues the transfers itself. */
  private func pump() {
    guard !entries.contains(where: { $0.stage == .downloading }),
      let at = entries.firstIndex(where: { $0.stage == .waiting }),
      let authorization
    else { return }
    entries[at].stage = .downloading
    let item = entries[at].item
    downloader.download(item, authorization: authorization) { [weak self] result in
      self?.downloadFinished(item.trackId, result: result)
    }
  }

  /** Every remaining song is downloaded (or none is left): forget the token. */
  private func releaseTokenIfDone() {
    let needsToken = entries.contains { $0.stage == .waiting || $0.stage == .downloading }
    if !needsToken { authorization = nil }
  }

  private func changed() {
    onProgress?(progress)
  }
}
