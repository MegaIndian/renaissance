import Foundation
import XCTest

@testable import PhoneSend

private struct Failure: Error {}

/** Downloads on demand: the test finishes each one. */
final class FakeDownloader: SendDownloader {
  var started: [(item: SendItem, authorization: String)] = []
  var completions: [String: (Result<(file: URL, ext: String, bytes: Int64), Error>) -> Void] = [:]
  var cancelled = 0

  func download(
    _ item: SendItem, authorization: String,
    completion: @escaping (Result<(file: URL, ext: String, bytes: Int64), Error>) -> Void
  ) {
    started.append((item, authorization))
    completions[item.trackId] = completion
  }

  func cancelAll() { cancelled += 1 }

  func succeed(_ trackId: String, bytes: Int64 = 4_000_000) {
    completions.removeValue(forKey: trackId)?(
      .success((URL(fileURLWithPath: "/tmp/\(trackId).mp3"), "mp3", bytes)))
  }

  func fail(_ trackId: String) {
    completions.removeValue(forKey: trackId)?(.failure(Failure()))
  }
}

final class FakeTransfer: SendTransfer {
  var sent: [(file: URL, metadata: [String: Any])] = []
  var discarded: [URL] = []
  var cancelled = 0
  var accepts = true

  func transfer(file: URL, metadata: [String: Any]) -> Bool {
    sent.append((file, metadata))
    return accepts
  }
  func cancelAll() { cancelled += 1 }
  func discard(_ file: URL) { discarded.append(file) }
}

final class SendQueueTests: XCTestCase {
  private var downloader = FakeDownloader()
  private var transfer = FakeTransfer()
  private var progress: [SendProgress] = []

  private func makeQueue() -> SendQueue {
    let queue = SendQueue(downloader: downloader, transfer: transfer)
    queue.onProgress = { [unowned self] in self.progress.append($0) }
    return queue
  }

  private func item(_ id: String) -> SendItem {
    SendItem(
      trackId: id, url: URL(string: "https://jf.example/Audio/\(id)/universal")!,
      metadata: ["title": "Song \(id)", "account": "srv:user"], duration: 180)
  }

  func testDownloadsOneAtATimeAndHandsEachFileToTheWatch() {
    let queue = makeQueue()
    XCTAssertEqual(queue.enqueue([item("a"), item("b")], authorization: "MediaBrowser Token=\"t\""), 2)
    XCTAssertEqual(downloader.started.map(\.item.trackId), ["a"])
    XCTAssertEqual(downloader.started.first?.authorization, "MediaBrowser Token=\"t\"")

    downloader.succeed("a", bytes: 3_500_000)
    XCTAssertEqual(downloader.started.map(\.item.trackId), ["a", "b"])
    let metadata = transfer.sent.first?.metadata
    XCTAssertEqual(metadata?["trackId"] as? String, "a")
    XCTAssertEqual(metadata?["kind"] as? String, "song")
    XCTAssertEqual(metadata?["bytes"] as? Int64, 3_500_000)
    XCTAssertEqual(metadata?["title"] as? String, "Song a")

    queue.transferFinished("a", error: nil)
    XCTAssertEqual(queue.progress, SendProgress(total: 2, sent: 1, failed: 0))
    XCTAssertEqual(transfer.discarded, [URL(fileURLWithPath: "/tmp/a.mp3")])
  }

  func testTheTokenNeverGoesWithTheFile() {
    let queue = makeQueue()
    queue.enqueue([item("a")], authorization: "MediaBrowser Token=\"secret\"")
    downloader.succeed("a")
    let values = transfer.sent.flatMap { $0.metadata.values.map { "\($0)" } }
    XCTAssertFalse(values.contains { $0.contains("secret") })
    XCTAssertFalse(values.contains { $0.contains("jf.example") })
  }

  func testTheTokenIsForgottenOnceEverySongIsDownloaded() {
    let queue = makeQueue()
    queue.enqueue([item("a")], authorization: "tok")
    XCTAssertTrue(queue.holdsToken)
    downloader.succeed("a")
    XCTAssertFalse(queue.holdsToken)
    queue.transferFinished("a", error: nil)
    XCTAssertFalse(queue.holdsToken)
  }

  func testASongAlreadyQueuedIsNotAddedTwice() {
    let queue = makeQueue()
    queue.enqueue([item("a"), item("b")], authorization: "tok")
    XCTAssertEqual(queue.enqueue([item("b"), item("c")], authorization: "tok"), 1)
    XCTAssertEqual(queue.queued, ["a", "b", "c"])
    XCTAssertEqual(queue.progress.total, 3)
  }

  func testAFailedDownloadGoesToTheBackAndCountsAsFailedAfterThreeTries() {
    let queue = makeQueue()
    queue.enqueue([item("a"), item("b")], authorization: "tok")
    downloader.fail("a")
    XCTAssertEqual(downloader.started.map(\.item.trackId), ["a", "b"])
    downloader.succeed("b")
    XCTAssertEqual(downloader.started.last?.item.trackId, "a")
    downloader.fail("a")
    downloader.fail("a")
    XCTAssertEqual(queue.progress, SendProgress(total: 2, sent: 0, failed: 1))
    XCTAssertEqual(queue.queued, ["b"])
  }

  func testAFailedTransferIsSentAgainWithoutDownloadingAgain() {
    let queue = makeQueue()
    queue.enqueue([item("a")], authorization: "tok")
    downloader.succeed("a")
    queue.transferFinished("a", error: Failure())
    XCTAssertEqual(transfer.sent.count, 2)
    XCTAssertEqual(downloader.started.count, 1)
    XCTAssertEqual(transfer.sent.last?.metadata["trackId"] as? String, "a")
    queue.transferFinished("a", error: Failure())
    queue.transferFinished("a", error: Failure())
    XCTAssertEqual(queue.progress, SendProgress(total: 1, sent: 0, failed: 1))
    XCTAssertEqual(transfer.discarded, [URL(fileURLWithPath: "/tmp/a.mp3")])
  }

  func testCancelDropsEverythingAndTheToken() {
    let queue = makeQueue()
    queue.enqueue([item("a"), item("b")], authorization: "tok")
    downloader.succeed("a")
    queue.cancelAll()
    XCTAssertEqual(queue.queued, [])
    XCTAssertFalse(queue.holdsToken)
    XCTAssertEqual(downloader.cancelled, 1)
    XCTAssertEqual(transfer.cancelled, 1)
    XCTAssertEqual(transfer.discarded, [URL(fileURLWithPath: "/tmp/a.mp3")])
    XCTAssertEqual(queue.progress, SendProgress())
  }

  func testADownloadThatEndsAfterACancelIsThrownAway() {
    let queue = makeQueue()
    queue.enqueue([item("a")], authorization: "tok")
    let late = downloader.completions["a"]
    queue.signedOut()
    late?(.success((URL(fileURLWithPath: "/tmp/late.mp3"), "mp3", 1)))
    XCTAssertTrue(transfer.sent.isEmpty)
    XCTAssertEqual(transfer.discarded, [URL(fileURLWithPath: "/tmp/late.mp3")])
  }

  func testANewRoundStartsCountingFromZero() {
    let queue = makeQueue()
    queue.enqueue([item("a")], authorization: "tok")
    downloader.succeed("a")
    queue.transferFinished("a", error: nil)
    XCTAssertFalse(queue.progress.active)
    queue.enqueue([item("b")], authorization: "tok")
    XCTAssertEqual(queue.progress, SendProgress(total: 1, sent: 0, failed: 0))
  }

  func testNoTokenNoWork() {
    let queue = makeQueue()
    XCTAssertEqual(queue.enqueue([item("a")], authorization: ""), 0)
    XCTAssertTrue(downloader.started.isEmpty)
  }

  func testAFileTheWatchLinkCannotTakeCountsAsFailedInsteadOfHanging() {
    let queue = makeQueue()
    transfer.accepts = false
    queue.enqueue([item("a"), item("b")], authorization: "tok")
    downloader.succeed("a")
    XCTAssertEqual(queue.progress, SendProgress(total: 2, sent: 0, failed: 1))
    XCTAssertEqual(transfer.discarded, [URL(fileURLWithPath: "/tmp/a.mp3")])
    XCTAssertEqual(queue.queued, ["b"])
  }
}
