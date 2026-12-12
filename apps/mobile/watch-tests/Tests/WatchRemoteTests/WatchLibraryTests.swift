import Foundation
import XCTest

@testable import WatchRemote

/** The library folder in memory; received files are real temporary files so deletes can be seen. */
final class MemoryFiles: LibraryFiles {
  var index: Data?
  var stored: [String: Int64] = [:]
  var deleted: [String] = []
  var failImport = false

  func loadIndex() -> Data? { index }
  func saveIndex(_ data: Data) { index = data }

  func importFile(from url: URL, named name: String) throws -> Int64 {
    if failImport { throw CocoaError(.fileWriteUnknown) }
    let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int64) ?? 0
    try? FileManager.default.removeItem(at: url)
    stored[name] = size
    return size
  }

  func deleteFile(named name: String) {
    stored.removeValue(forKey: name)
    deleted.append(name)
  }
}

@MainActor
final class WatchLibraryTests: XCTestCase {
  private var files = MemoryFiles()

  /** A received file of `bytes` bytes in the temporary folder, as WatchConnectivity hands it over. */
  private func incoming(_ bytes: Int) throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try Data(count: bytes).write(to: url)
    return url
  }

  private func metadata(
    _ trackId: String, bytes: Int64, collection: String = "al1", kind: String = "album"
  ) -> [String: Any] {
    [
      "v": 1, "kind": "song", "trackId": trackId, "title": "Song \(trackId)", "artist": "Kevin",
      "album": "Royalty Free", "duration": 180.0, "ext": "mp3", "bytes": bytes,
      "account": "srv:user",
      "collectionId": collection, "collectionKind": kind, "collectionTitle": "Royalty Free",
      "collectionSubtitle": "Kevin",
    ]
  }

  func testAFileIsKeptAndCountedAgainstTheCap() throws {
    let library = WatchLibrary(files: files)
    XCTAssertEqual(library.cap, WatchLibrary.defaultCap)
    let result = library.receiveFile(at: try incoming(2_000), metadata: metadata("t1", bytes: 2_000))
    XCTAssertEqual(result, .added)
    XCTAssertEqual(library.used, 2_000)
    XCTAssertEqual(library.song("t1")?.file, "t1.mp3")
    XCTAssertEqual(library.collections.map(\.id), ["album:al1"])
    XCTAssertEqual(library.songs(in: library.collections[0]).map(\.trackId), ["t1"])
  }

  func testAFileOverTheCapIsRefusedAndTheWatchSaysItIsFull() throws {
    let library = WatchLibrary(files: files)
    library.setCap(WatchLibrary.caps[0])
    let big = WatchLibrary.caps[0] + 1
    let url = try incoming(10)
    XCTAssertEqual(library.receiveFile(at: url, metadata: metadata("t1", bytes: big)), .full)
    XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    XCTAssertEqual(library.used, 0)
    XCTAssertNotNil(library.summary()["fullAt"])
  }

  func testASongRefusedForRoomIsNotCountedAsOnItsWay() throws {
    let library = WatchLibrary(files: files)
    library.setCap(150)
    library.receiveManifest([
      "v": 1, "kind": "collection",
      "collection": ["id": "al1", "kind": "album", "title": "Royalty Free", "trackIds": ["t1", "t2", "t3"]],
    ])
    _ = library.receiveFile(at: try incoming(100), metadata: metadata("t1", bytes: 100))
    XCTAssertEqual(library.receiveFile(at: try incoming(100), metadata: metadata("t2", bytes: 100)), .full)
    XCTAssertEqual(library.waiting(in: library.collections[0]), 1)
  }

  func testAFullSendLeavesNoEmptyCollection() throws {
    let library = WatchLibrary(files: files)
    library.setCap(WatchLibrary.caps[0])
    let big = WatchLibrary.caps[0] + 1
    _ = library.receiveFile(at: try incoming(10), metadata: metadata("t1", bytes: big))
    XCTAssertTrue(library.collections.isEmpty)
  }

  func testTheRealSizeCountsWhenTheEstimateWasLow() throws {
    let library = WatchLibrary(files: files)
    library.setCap(3_000)
    XCTAssertEqual(
      library.receiveFile(at: try incoming(2_000), metadata: metadata("t1", bytes: 10)), .added)
    // Says 10 bytes, is 2 000: over the cap once it is read, so it goes.
    XCTAssertEqual(
      library.receiveFile(at: try incoming(2_000), metadata: metadata("t2", bytes: 10)), .full)
    XCTAssertEqual(files.stored.keys.sorted(), ["t1.mp3"])
  }

  func testTheSameSongTwiceIsKeptOnce() throws {
    let library = WatchLibrary(files: files)
    _ = library.receiveFile(at: try incoming(100), metadata: metadata("t1", bytes: 100))
    let again = metadata("t1", bytes: 100, collection: "pl1", kind: "playlist")
    XCTAssertEqual(library.receiveFile(at: try incoming(100), metadata: again), .duplicate)
    XCTAssertEqual(library.used, 100)
    XCTAssertEqual(library.collections.map(\.id), ["playlist:pl1", "album:al1"])
    XCTAssertEqual(library.songs(in: library.collections[0]).map(\.trackId), ["t1"])
  }

  func testTheManifestSetsTheOrderAndShowsWhatIsStillOnItsWay() throws {
    let library = WatchLibrary(files: files)
    _ = library.receiveFile(at: try incoming(100), metadata: metadata("t2", bytes: 100))
    library.receiveManifest([
      "v": 1, "kind": "collection",
      "collection": [
        "id": "al1", "kind": "album", "title": "Royalty Free", "subtitle": "Kevin",
        "trackIds": ["t1", "t2", "t3"],
      ],
    ])
    let collection = library.collections[0]
    XCTAssertEqual(collection.trackIds, ["t1", "t2", "t3"])
    XCTAssertEqual(library.waiting(in: collection), 2)
  }

  func testRemovingACollectionKeepsSongsAnotherOneHolds() throws {
    let library = WatchLibrary(files: files)
    _ = library.receiveFile(at: try incoming(100), metadata: metadata("t1", bytes: 100))
    _ = library.receiveFile(at: try incoming(100), metadata: metadata("t2", bytes: 100))
    _ = library.receiveFile(
      at: try incoming(100), metadata: metadata("t2", bytes: 100, collection: "s", kind: "song"))
    library.remove("album:al1")
    XCTAssertEqual(files.deleted, ["t1.mp3"])
    XCTAssertNil(library.song("t1"))
    XCTAssertNotNil(library.song("t2"))
    XCTAssertEqual(library.used, 100)
  }

  func testTheLibraryComesBackAfterARestart() throws {
    let library = WatchLibrary(files: files)
    library.setCap(WatchLibrary.caps[1])
    _ = library.receiveFile(at: try incoming(100), metadata: metadata("t1", bytes: 100))
    let again = WatchLibrary(files: files)
    XCTAssertEqual(again.cap, WatchLibrary.caps[1])
    XCTAssertEqual(again.song("t1")?.account, "srv:user")
    XCTAssertEqual(again.summary()["trackIds"] as? [String], ["t1"])
  }

  func testAStrangeIdIsRefusedAndAnOddTypeIsNamedMp3() throws {
    let library = WatchLibrary(files: files)
    XCTAssertEqual(
      library.receiveFile(at: try incoming(10), metadata: metadata("../../etc/passwd", bytes: 10)),
      .invalid)
    var odd = metadata("t1", bytes: 10)
    odd["ext"] = "sh"
    XCTAssertEqual(library.receiveFile(at: try incoming(10), metadata: odd), .added)
    XCTAssertEqual(library.song("t1")?.file, "t1.mp3")
    XCTAssertEqual(WatchLibrary.safeName("../a b"), "ab")
  }

  func testAFileWithoutADescriptionIsDropped() throws {
    let library = WatchLibrary(files: files)
    let url = try incoming(10)
    XCTAssertEqual(library.receiveFile(at: url, metadata: ["kind": "song"]), .invalid)
    XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
  }

  func testAFailedMoveKeepsNothing() throws {
    let library = WatchLibrary(files: files)
    files.failImport = true
    XCTAssertEqual(
      library.receiveFile(at: try incoming(10), metadata: metadata("t1", bytes: 10)), .failed)
    XCTAssertEqual(library.used, 0)
  }
}

final class MemoryReports: ReportStore {
  var data: Data?
  func load() -> Data? { data }
  func save(_ data: Data) { self.data = data }
}

@MainActor
final class PlayReportQueueTests: XCTestCase {
  private var clock = Date(timeIntervalSince1970: 1_765_500_000)
  private let store = MemoryReports()

  private func makeQueue() -> PlayReportQueue {
    PlayReportQueue(store: store, now: { [unowned self] in self.clock })
  }

  func testPlaysWaitOnDiskUntilThePhoneAnswers() {
    let queue = makeQueue()
    queue.record(trackId: "t1", account: "srv:user", at: clock)
    queue.record(trackId: "t2", account: "srv:user", at: clock)
    let reopened = makeQueue()
    XCTAssertEqual(reopened.pending.map(\.trackId), ["t1", "t2"])
    XCTAssertGreaterThan(reopened.pending[1].id, reopened.pending[0].id)
  }

  func testABatchIsSentOnceThenAgainOnlyWhenUnanswered() {
    let queue = makeQueue()
    queue.record(trackId: "t1", account: "a", at: clock)
    XCTAssertEqual(queue.batch()?.count, 1)
    XCTAssertNil(queue.batch())
    clock += PlayReportQueue.resendAfter
    XCTAssertEqual(queue.batch()?.count, 1)
  }

  func testANewPlaySendsAtOnceWithTheOnesStillWaiting() {
    let queue = makeQueue()
    queue.record(trackId: "t1", account: "a", at: clock)
    _ = queue.batch()
    queue.record(trackId: "t2", account: "a", at: clock)
    XCTAssertEqual(queue.batch()?.map(\.trackId), ["t1", "t2"])
  }

  func testTheAnswerDropsWhatThePhoneHandled() {
    let queue = makeQueue()
    queue.record(trackId: "t1", account: "a", at: clock)
    queue.record(trackId: "t2", account: "a", at: clock)
    let first = queue.pending[0].id
    queue.acknowledge(upTo: first)
    XCTAssertEqual(queue.pending.map(\.trackId), ["t2"])
    XCTAssertEqual(makeQueue().pending.map(\.trackId), ["t2"])
  }

  func testAFailedSendIsTriedAtTheNextChance() {
    let queue = makeQueue()
    queue.record(trackId: "t1", account: "a", at: clock)
    _ = queue.batch()
    queue.sendFailed()
    XCTAssertEqual(queue.batch()?.count, 1)
  }

  func testIdsKeepRisingWhenTheClockGoesBack() {
    let queue = makeQueue()
    queue.record(trackId: "t1", account: "a", at: clock)
    queue.record(trackId: "t2", account: "a", at: clock - 3_600)
    XCTAssertGreaterThan(queue.pending[1].id, queue.pending[0].id)
  }

  func testTheOldestGoFirstPastTheLimit() {
    let queue = makeQueue()
    for i in 0...PlayReportQueue.limit { queue.record(trackId: "t\(i)", account: "a", at: clock) }
    XCTAssertEqual(queue.pending.count, PlayReportQueue.limit)
    XCTAssertEqual(queue.pending.first?.trackId, "t1")
  }

  func testTheMessageCarriesTheTimeItWasPlayed() {
    let queue = makeQueue()
    queue.record(trackId: "t1", account: "srv:user", at: clock)
    let message = queue.pending[0].message
    XCTAssertEqual(message["playedAt"] as? Int64, Int64(clock.timeIntervalSince1970 * 1000))
    XCTAssertEqual(message["account"] as? String, "srv:user")
  }
}

final class ListenTrackerTests: XCTestCase {
  func testHalfTheSongCounts() {
    var tracker = ListenTracker()
    tracker.start(trackId: "t1", duration: 180)
    XCTAssertFalse(tracker.heard(89))
    XCTAssertTrue(tracker.heard(1))
    XCTAssertFalse(tracker.heard(60))
    XCTAssertFalse(tracker.finished())
  }

  func testFourMinutesCountForALongSong() {
    var tracker = ListenTracker()
    tracker.start(trackId: "t1", duration: 1_200)
    XCTAssertFalse(tracker.heard(239))
    XCTAssertTrue(tracker.heard(1))
  }

  func testTheEndCountsWhenSkippingAhead() {
    var tracker = ListenTracker()
    tracker.start(trackId: "t1", duration: 180)
    XCTAssertTrue(tracker.finished())
    tracker.start(trackId: "t2", duration: 180)
    XCTAssertFalse(tracker.heard(0))
  }
}

final class LocalQueueTests: XCTestCase {
  func testPlaysOnToTheEndThenStops() {
    var queue = LocalQueue(trackIds: ["a", "b"], start: 0)
    XCTAssertEqual(queue.current, "a")
    XCTAssertEqual(queue.next(), "b")
    XCTAssertNil(queue.next())
    XCTAssertEqual(queue.current, "b")
  }

  func testPreviousRestartsPastThreeSeconds() {
    var queue = LocalQueue(trackIds: ["a", "b"], start: 1)
    XCTAssertFalse(queue.previous(position: 10))
    XCTAssertEqual(queue.current, "b")
    XCTAssertTrue(queue.previous(position: 1))
    XCTAssertEqual(queue.current, "a")
    XCTAssertFalse(queue.previous(position: 0))
  }

  func testRemovingSongsKeepsThePlace() {
    var queue = LocalQueue(trackIds: ["a", "b", "c"], start: 2)
    queue.remove(["a"])
    XCTAssertEqual(queue.current, "c")
    queue.remove(["c"])
    XCTAssertEqual(queue.current, "b")
  }
}
