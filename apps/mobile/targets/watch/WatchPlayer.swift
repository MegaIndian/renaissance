import AVFoundation
import Combine
import MediaPlayer

/**
 * Playback on the watch itself (F55, ADR 0040): the songs the phone sent, through the watch's own
 * speaker or Bluetooth headphones. The audio session is long-form audio, so watchOS sends the sound
 * to headphones; with none connected, activating it shows the system's route picker, and a refusal
 * leaves the player stopped with a word on screen. Plays count by `ListenTracker` and wait in
 * `PlayReportQueue` for the phone. The system's Now Playing (the app's own screen, the Now Playing
 * app and the watch face) reads `MPNowPlayingInfoCenter` and sends its presses through
 * `MPRemoteCommandCenter`.
 */
@MainActor
final class WatchPlayer: ObservableObject {
  enum Route: Equatable {
    case idle
    /** The route picker is up (or the session is being activated). */
    case asking
    case ready
    /** No headphones were chosen: nothing plays. */
    case refused
  }

  @Published private(set) var current: WatchSong?
  @Published private(set) var playing = false
  @Published private(set) var route: Route = .idle

  private let library: WatchLibrary
  private let files: DiskFiles
  private let reports: PlayReportQueue
  /** A play was recorded: the link sends the plays to the phone. */
  var onPlayRecorded: (() -> Void)?

  private let player = AVPlayer()
  private var queue = LocalQueue()
  private var tracker = ListenTracker()
  private var tick: Any?
  private var lastTick: Date?
  private var ticks = 0
  private var endObserver: NSObjectProtocol?
  private var interruptionObserver: NSObjectProtocol?
  private var routeObserver: NSObjectProtocol?

  init(library: WatchLibrary, files: DiskFiles, reports: PlayReportQueue) {
    self.library = library
    self.files = files
    self.reports = reports
    player.automaticallyWaitsToMinimizeStalling = false
    tick = player.addPeriodicTimeObserver(
      forInterval: CMTime(seconds: 1, preferredTimescale: 10), queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated { self?.onTick() }
    }
    endObserver = NotificationCenter.default.addObserver(
      forName: AVPlayerItem.didPlayToEndTimeNotification, object: nil, queue: .main
    ) { [weak self] note in
      MainActor.assumeIsolated {
        guard let self, (note.object as? AVPlayerItem) === self.player.currentItem else { return }
        self.finished()
      }
    }
    interruptionObserver = NotificationCenter.default.addObserver(
      forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
    ) { [weak self] note in
      let began =
        (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt)
        == AVAudioSession.InterruptionType.began.rawValue
      MainActor.assumeIsolated {
        // A call or an alarm took the audio: show it paused; the person presses play again.
        if began { self?.setPlaying(false) }
      }
    }
    routeObserver = NotificationCenter.default.addObserver(
      forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main
    ) { [weak self] note in
      let gone =
        (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt)
        == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue
      MainActor.assumeIsolated {
        // The headphones went away: the system paused; the next play asks for a route again.
        guard gone, let self else { return }
        self.setPlaying(false)
        self.route = .idle
      }
    }
    setUpRemoteCommands()
  }

  /** Play a collection, from one of its songs or from the start. */
  func play(_ collection: WatchCollection, from trackId: String? = nil) {
    let ids = library.songs(in: collection).map(\.trackId)
    guard !ids.isEmpty else { return }
    queue = LocalQueue(trackIds: ids, start: trackId.flatMap { ids.firstIndex(of: $0) } ?? 0)
    withRoute { [weak self] in
      guard let self else { return }
      self.load(self.queue.current)
      self.setPlaying(true)
    }
  }

  func togglePlay() {
    if playing {
      setPlaying(false)
    } else if current != nil {
      withRoute { [weak self] in self?.setPlaying(true) }
    }
  }

  func next() {
    guard let id = queue.next() else { return }
    load(id)
  }

  func previous() {
    if queue.previous(position: player.currentTime().seconds) {
      load(queue.current)
    } else {
      player.seek(to: .zero)
      restartCount()
      updateNowPlaying()
    }
  }

  func stop() {
    setPlaying(false)
    player.replaceCurrentItem(with: nil)
    current = nil
    queue = LocalQueue()
    MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
  }

  /** Songs left the watch: the queue forgets them; the song playing stops if it was one. */
  func removed(_ trackIds: Set<String>) {
    guard !trackIds.isEmpty else { return }
    if let current, trackIds.contains(current.trackId) {
      stop()
      return
    }
    queue.remove(trackIds)
  }

  // MARK: Audio route

  /**
   * Long-form audio: watchOS routes it to Bluetooth headphones and, when none is connected, shows
   * its route picker while activating. `work` runs once a route is chosen.
   */
  private func withRoute(_ work: @escaping @MainActor () -> Void) {
    if route == .ready {
      work()
      return
    }
    route = .asking
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(.playback, mode: .default, policy: .longFormAudio)
    } catch {
      NSLog("[RenaissanceWatch] audio category refused: \(error.localizedDescription)")
      route = .refused
      return
    }
    session.activate(options: []) { [weak self] success, error in
      if let error {
        NSLog("[RenaissanceWatch] audio session not active: \(error.localizedDescription)")
      }
      Task { @MainActor in
        guard let self else { return }
        self.route = success ? .ready : .refused
        if success { work() }
      }
    }
  }

  // MARK: Playing

  private func load(_ trackId: String?) {
    guard let trackId, let song = library.song(trackId) else {
      stop()
      return
    }
    current = song
    tracker.start(trackId: song.trackId, duration: song.duration)
    lastTick = nil
    player.replaceCurrentItem(with: AVPlayerItem(url: files.url(of: song.file)))
    if playing { player.play() }
    updateNowPlaying()
  }

  private func setPlaying(_ value: Bool) {
    playing = value && current != nil
    if playing {
      player.play()
    } else {
      player.pause()
      lastTick = nil
    }
    updateNowPlaying()
  }

  private func onTick() {
    guard playing, player.rate > 0 else {
      lastTick = nil
      return
    }
    let now = Date()
    // Now Playing counts on from the last elapsed time it was given; refresh it now and then so the
    // system's screen does not drift or show a stale state.
    ticks += 1
    if ticks % 5 == 0 { updateNowPlaying() }
    // Time heard, not the position: a seek forward does not count as listening.
    if let lastTick, tracker.heard(min(2, now.timeIntervalSince(lastTick))) { record() }
    lastTick = now
  }

  private func finished() {
    if tracker.finished() { record() }
    if let id = queue.next() {
      load(id)
    } else {
      setPlaying(false)
      player.seek(to: .zero)
      restartCount()
      updateNowPlaying()
    }
  }

  /** The song starts again from the top: hearing it again is another play. */
  private func restartCount() {
    if let current { tracker.start(trackId: current.trackId, duration: current.duration) }
    lastTick = nil
  }

  private func record() {
    guard let current else { return }
    reports.record(trackId: current.trackId, account: current.account, at: Date())
    onPlayRecorded?()
  }

  // MARK: Now Playing

  private func updateNowPlaying() {
    guard let current else {
      MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
      return
    }
    var info: [String: Any] = [
      MPMediaItemPropertyTitle: current.title,
      MPMediaItemPropertyArtist: current.artist,
      MPMediaItemPropertyAlbumTitle: current.album,
      MPMediaItemPropertyPlaybackDuration: current.duration,
      MPNowPlayingInfoPropertyElapsedPlaybackTime: max(0, player.currentTime().seconds.isFinite
        ? player.currentTime().seconds : 0),
      MPNowPlayingInfoPropertyPlaybackRate: playing ? 1.0 : 0.0,
    ]
    info[MPNowPlayingInfoPropertyMediaType] = MPNowPlayingInfoMediaType.audio.rawValue
    MPNowPlayingInfoCenter.default().nowPlayingInfo = info
  }

  private func setUpRemoteCommands() {
    let center = MPRemoteCommandCenter.shared()
    center.playCommand.addTarget { [weak self] _ in
      MainActor.assumeIsolated { self?.togglePlayIf(false) }
      return .success
    }
    center.pauseCommand.addTarget { [weak self] _ in
      MainActor.assumeIsolated { self?.togglePlayIf(true) }
      return .success
    }
    center.togglePlayPauseCommand.addTarget { [weak self] _ in
      MainActor.assumeIsolated { self?.togglePlay() }
      return .success
    }
    center.nextTrackCommand.addTarget { [weak self] _ in
      MainActor.assumeIsolated { self?.next() }
      return .success
    }
    center.previousTrackCommand.addTarget { [weak self] _ in
      MainActor.assumeIsolated { self?.previous() }
      return .success
    }
  }

  private func togglePlayIf(_ wasPlaying: Bool) {
    if playing == wasPlaying { togglePlay() }
  }
}
