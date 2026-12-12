import Foundation
import XCTest

@testable import WatchRemote

/** Records what the watch would send the phone. */
final class RecordingChannel: PhoneChannel {
  var isReachable = true
  var sent: [[String: Any]] = []
  var stateRequests = 0

  func send(_ message: [String: Any]) {
    sent.append(message)
  }

  func requestState() {
    stateRequests += 1
  }

  var commands: [String] {
    sent.compactMap { $0["command"] as? String }
  }
}

/** The fixtures the phone's Jest test reads too (`src/lib/watch-protocol.test.ts`). */
private func fixtures() throws -> [String: Any] {
  let url = try XCTUnwrap(Bundle.module.url(forResource: "protocol", withExtension: "json"))
  let object = try JSONSerialization.jsonObject(with: Data(contentsOf: url))
  return try XCTUnwrap(object as? [String: Any])
}

@MainActor
final class RemoteModelTests: XCTestCase {
  private var clock = Date(timeIntervalSince1970: 1_765_500_000)
  private var scheduled: [@MainActor () -> Void] = []
  private var channel = RecordingChannel()

  private func makeModel() -> RemoteModel {
    RemoteModel(
      channel: channel,
      now: { [unowned self] in self.clock },
      schedule: { [unowned self] _, work in self.scheduled.append(work) })
  }

  private func state() throws -> [String: Any] {
    try XCTUnwrap(fixtures()["state"] as? [String: Any])
  }

  func testCommandsMatchThePhonesFixtures() throws {
    let list = try XCTUnwrap(fixtures()["commands"] as? [[String: Any]])
    let byName = Dictionary(
      uniqueKeysWithValues: list.map { ($0["name"] as! String, $0["message"] as! [String: Any]) })
    let commands: [String: RemoteCommand] = [
      "play": .play, "pause": .pause, "next": .next, "previous": .previous,
      "volume": .volume(0.4), "like": .like(trackId: "t1", liked: true),
    ]
    XCTAssertEqual(Set(byName.keys), Set(commands.keys))
    for (name, command) in commands {
      let expected = try XCTUnwrap(byName[name]) as NSDictionary
      XCTAssertEqual(command.message(id: 7) as NSDictionary, expected, name)
    }
  }

  func testReadsThePhonesState() throws {
    let model = makeModel()
    model.receive(try state())
    let song = try XCTUnwrap(model.nowPlaying)
    XCTAssertEqual(song.trackId, "t1")
    XCTAssertEqual(song.title, "Song One")
    XCTAssertEqual(song.artist, "Artist A")
    XCTAssertEqual(song.duration, 200)
    XCTAssertTrue(song.playing)
    XCTAssertTrue(song.hasNext)
    XCTAssertFalse(song.liked)
    XCTAssertEqual(model.volume, 0.8, accuracy: 0.0001)
    XCTAssertTrue(model.heardFromPhone)
  }

  func testNothingPlayingIsHeardButShowsNoSong() throws {
    let model = makeModel()
    model.receive(try XCTUnwrap(fixtures()["nothingPlaying"] as? [String: Any]))
    XCTAssertNil(model.nowPlaying)
    XCTAssertTrue(model.heardFromPhone)
  }

  func testIgnoresOtherVersionsAndReplies() throws {
    let model = makeModel()
    var newer = try state()
    newer["v"] = 2
    model.receive(newer)
    model.receive(["ok": true])
    model.receive(RemoteCommand.stateRequest)
    XCTAssertNil(model.nowPlaying)
    XCTAssertFalse(model.heardFromPhone)
  }

  func testProgressCountsOnWhilePlayingAndStopsAtTheEnd() throws {
    let model = makeModel()
    model.receive(try state())
    let song = try XCTUnwrap(model.nowPlaying)
    XCTAssertEqual(song.position(at: song.at.addingTimeInterval(10)), 40, accuracy: 0.001)
    XCTAssertEqual(song.progress(at: song.at.addingTimeInterval(70)), 0.5, accuracy: 0.001)
    XCTAssertEqual(song.position(at: song.at.addingTimeInterval(1000)), 200)
    XCTAssertEqual(song.position(at: song.at.addingTimeInterval(-5)), 30)
  }

  func testBufferingHoldsTheClock() throws {
    let model = makeModel()
    var message = try state()
    message["buffering"] = true
    model.receive(message)
    let song = try XCTUnwrap(model.nowPlaying)
    XCTAssertTrue(song.playing)
    XCTAssertEqual(song.position(at: song.at.addingTimeInterval(10)), 30)
  }

  func testPlayPauseSendsTheExplicitCommandAndFreezesTheClock() throws {
    let model = makeModel()
    var message = try state()
    message["at"] = clock.timeIntervalSince1970 * 1000
    model.receive(message)
    clock = clock.addingTimeInterval(5)
    model.togglePlay()
    XCTAssertEqual(channel.commands, ["pause"])
    let paused = try XCTUnwrap(model.nowPlaying)
    XCTAssertFalse(paused.playing)
    XCTAssertEqual(paused.position(at: clock.addingTimeInterval(60)), 35, accuracy: 0.001)
    model.togglePlay()
    XCTAssertEqual(channel.commands, ["pause", "play"])
  }

  func testSkipsOnlyWhereThePhoneHasASong() throws {
    let model = makeModel()
    var message = try state()
    message["hasNext"] = false
    model.receive(message)
    model.next()
    model.previous()
    XCTAssertEqual(channel.commands, ["previous"])
  }

  func testLikeNamesTheSongAndFlipsTheHeart() throws {
    let model = makeModel()
    model.receive(try state())
    model.toggleLike()
    XCTAssertEqual(channel.sent.last?["trackId"] as? String, "t1")
    XCTAssertEqual(channel.sent.last?["value"] as? Bool, true)
    XCTAssertEqual(model.nowPlaying?.liked, true)
  }

  func testUnreachablePhoneChangesNothingAndSaysSo() throws {
    let model = makeModel()
    model.receive(try state())
    channel.isReachable = false
    model.togglePlay()
    model.toggleLike()
    XCTAssertTrue(channel.sent.isEmpty)
    XCTAssertEqual(model.nowPlaying?.playing, true)
    XCTAssertEqual(model.nowPlaying?.liked, false)
    XCTAssertTrue(model.phoneDidNotAnswer)
    XCTAssertFalse(model.reachable)
    channel.isReachable = true
    model.receive(try state())
    XCTAssertFalse(model.phoneDidNotAnswer)
  }

  func testCrownSendsAtOnceThenCoalescesToTheLastValue() throws {
    let model = makeModel()
    model.receive(try state())
    model.crownChanged(to: 0.7)
    model.crownChanged(to: 0.66)
    model.crownChanged(to: 0.6)
    XCTAssertEqual(channel.sent.compactMap { $0["value"] as? Double }, [0.7])
    // The press timeout check, then one volume flush.
    XCTAssertEqual(scheduled.count, 2)
    clock = clock.addingTimeInterval(RemoteModel.volumeInterval)
    scheduled.removeLast()()
    XCTAssertEqual(channel.sent.compactMap { $0["value"] as? Double }, [0.7, 0.6])
    XCTAssertEqual(model.volume, 0.6, accuracy: 0.0001)
  }

  func testCrownClampsAndIgnoresNoMovement() throws {
    let model = makeModel()
    model.receive(try state())
    model.crownChanged(to: 0.8)
    XCTAssertTrue(channel.sent.isEmpty)
    model.crownChanged(to: 1.4)
    XCTAssertEqual(channel.sent.last?["value"] as? Double, 1)
  }

  func testAStateFromBeforeTheLastPressIsIgnoredUntilThePhoneCatchesUp() throws {
    let model = makeModel()
    model.receive(try state())
    model.crownChanged(to: 0.3)
    model.togglePlay()
    let pressId = try XCTUnwrap(channel.sent.last?["id"] as? Int64)
    XCTAssertGreaterThan(pressId, channel.sent.first?["id"] as? Int64 ?? .max)
    XCTAssertGreaterThan(pressId, Int64(Int32.max), "a time in ms")
    // Late: taken before the presses landed.
    model.receive(try state())
    XCTAssertEqual(model.volume, 0.3, accuracy: 0.0001)
    XCTAssertEqual(model.nowPlaying?.playing, false)
    // The phone has applied the last press.
    var caughtUp = try state()
    // As the phone's JavaScript sends it: a double.
    caughtUp["ack"] = NSNumber(value: Double(pressId))
    caughtUp["volume"] = 0.3
    caughtUp["playing"] = false
    model.receive(caughtUp)
    XCTAssertEqual(model.nowPlaying?.volume ?? 0, 0.3, accuracy: 0.0001)
    caughtUp["volume"] = 0.5
    model.receive(caughtUp)
    XCTAssertEqual(model.volume, 0.5, accuracy: 0.0001)
  }

  func testALostPressStopsHoldingBackThePhoneAfterAWhile() throws {
    let model = makeModel()
    model.receive(try state())
    model.togglePlay()
    model.receive(try state())
    XCTAssertEqual(model.nowPlaying?.playing, false)
    XCTAssertEqual(scheduled.count, 1)
    clock = clock.addingTimeInterval(RemoteModel.pressTimeout)
    scheduled.removeFirst()()
    XCTAssertEqual(channel.stateRequests, 1)
    // Back to what the phone last confirmed, with a word that it did not answer.
    XCTAssertEqual(model.nowPlaying?.playing, true)
    XCTAssertTrue(model.phoneDidNotAnswer)
    model.receive(try state())
    XCTAssertEqual(model.nowPlaying?.playing, true)
  }

  func testASuspendedPhoneThatSendsNothingStillGetsTheWatchBack() throws {
    let model = makeModel()
    model.receive(try state())
    model.togglePlay()
    XCTAssertEqual(model.nowPlaying?.playing, false)
    // A second press restarts the wait.
    clock = clock.addingTimeInterval(20)
    model.toggleLike()
    clock = clock.addingTimeInterval(10)
    scheduled.removeFirst()()
    XCTAssertEqual(channel.stateRequests, 0)
    clock = clock.addingTimeInterval(20)
    scheduled.removeFirst()()
    XCTAssertEqual(channel.stateRequests, 1)
    XCTAssertEqual(model.nowPlaying?.playing, true)
    XCTAssertEqual(model.nowPlaying?.liked, false)
    XCTAssertTrue(model.phoneDidNotAnswer)
  }

  func testAFailedSendPutsThePhonesWordBackAtOnce() throws {
    let model = makeModel()
    model.receive(try state())
    model.togglePlay()
    model.crownChanged(to: 0.2)
    model.sendFailed()
    XCTAssertEqual(model.nowPlaying?.playing, true)
    XCTAssertEqual(model.volume, 0.8, accuracy: 0.0001)
    XCTAssertTrue(model.phoneDidNotAnswer)
    var newer = try state()
    newer["position"] = 50
    model.receive(newer)
    XCTAssertEqual(model.nowPlaying?.position ?? 0, 50, accuracy: 0.001)
  }

  func testPressIdsKeepRisingWithinOneMillisecond() throws {
    let model = makeModel()
    model.receive(try state())
    model.next()
    model.previous()
    let ids = channel.sent.compactMap { $0["id"] as? Int64 }
    XCTAssertEqual(ids.count, 2)
    XCTAssertLessThan(ids[0], ids[1])
  }

  func testCrownDoesNothingWithNothingPlaying() {
    let model = makeModel()
    model.crownChanged(to: 0.2)
    XCTAssertTrue(channel.sent.isEmpty)
  }
}
