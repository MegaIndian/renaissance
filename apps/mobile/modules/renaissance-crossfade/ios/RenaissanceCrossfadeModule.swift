import AVFoundation
import ExpoModulesCore

/**
 * The crossfade's second player (F32, ADR 0021). react-native-track-player plays one item at a
 * time, so the end of the outgoing song plays here, on an AVPlayer of its own, while RNTP has
 * already moved on to the next song and fades it in from JavaScript.
 *
 * JavaScript calls `prepare` a few seconds before the fade, with the outgoing stream and the second
 * the fade starts at: the item is buffered, seeked and prerolled, silent. `start` plays it from
 * where RNTP is at that moment and fades it out with an equal-power curve (cosine) over the fade's
 * length, then lets it go. RNTP's player, items and audio session are not touched.
 */
public class RenaissanceCrossfadeModule: Module {
  private var player: AVPlayer?
  private var statusObservation: NSKeyValueObservation?
  private var fadeTimer: Timer?
  private var timeout: DispatchWorkItem?
  private var ready = false
  /** Resolves the prepare in flight; `stop` answers it with false so no promise is left hanging. */
  private var pending: ((Bool) -> Void)?

  public func definition() -> ModuleDefinition {
    Name("RenaissanceCrossfade")

    /** Buffer `url` at `position` seconds, silent and paused. Resolves false when it cannot. */
    AsyncFunction("prepare") { (url: String, position: Double, promise: Promise) in
      self.stop()
      guard let source = URL(string: url) else {
        promise.resolve(false)
        return
      }
      let item = AVPlayerItem(url: source)
      item.preferredForwardBufferDuration = 20
      let player = AVPlayer(playerItem: item)
      player.automaticallyWaitsToMinimizeStalling = false
      player.volume = 0
      self.player = player
      var settled = false
      let settle: (Bool) -> Void = { ok in
        if settled { return }
        settled = true
        self.pending = nil
        self.timeout?.cancel()
        self.timeout = nil
        self.statusObservation = nil
        self.ready = ok && self.player === player
        promise.resolve(self.ready)
      }
      self.pending = settle
      let timeout = DispatchWorkItem { settle(false) }
      self.timeout = timeout
      DispatchQueue.main.asyncAfter(deadline: .now() + 10, execute: timeout)
      self.statusObservation = item.observe(\.status, options: [.initial, .new]) { item, _ in
        DispatchQueue.main.async {
          switch item.status {
          case .readyToPlay:
            let time = CMTime(seconds: position, preferredTimescale: 600)
            player.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero) { done in
              guard done else { return settle(false) }
              player.preroll(atRate: 1) { _ in DispatchQueue.main.async { settle(true) } }
            }
          case .failed:
            settle(false)
          default:
            break
          }
        }
      }
    }.runOnQueue(.main)

    /**
     * Play the prepared tail from `position` at `volume` and fade it to silence over `seconds`.
     * Resolves false when nothing is prepared, so JavaScript falls back to a fade without overlap.
     */
    AsyncFunction("start") { (position: Double, volume: Double, seconds: Double, promise: Promise) in
      guard let player = self.player, self.ready else {
        promise.resolve(false)
        return
      }
      let begin = {
        player.volume = Float(max(0, min(1, volume)))
        player.play()
        self.fade(player: player, from: volume, over: seconds)
        promise.resolve(true)
      }
      if abs(player.currentTime().seconds - position) > 0.08 {
        let time = CMTime(seconds: position, preferredTimescale: 600)
        player.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero) { _ in
          DispatchQueue.main.async {
            // A stop during the seek (a pause, a skip) wins: this player stays silent.
            guard self.player === player, self.ready else {
              promise.resolve(false)
              return
            }
            begin()
          }
        }
      } else {
        begin()
      }
    }.runOnQueue(.main)

    /** Silence and release the tail (a pause, a seek or a skip during the fade). */
    AsyncFunction("stop") {
      self.stop()
    }.runOnQueue(.main)

    /** What the tail is doing, for checking the crossfade on a simulator or a device. */
    AsyncFunction("state") { () -> [String: Any] in
      guard let player = self.player else {
        return ["prepared": false, "playing": false, "volume": 0, "position": 0]
      }
      return [
        "prepared": self.ready,
        "playing": player.timeControlStatus == .playing,
        "volume": Double(player.volume),
        "position": player.currentTime().seconds,
      ]
    }.runOnQueue(.main)

    OnDestroy {
      DispatchQueue.main.async { self.stop() }
    }
  }

  private func fade(player: AVPlayer, from volume: Double, over seconds: Double) {
    fadeTimer?.invalidate()
    let started = Date()
    let length = max(0.05, seconds)
    let timer = Timer(timeInterval: 1.0 / 30.0, repeats: true) { [weak self] timer in
      let progress = min(1, Date().timeIntervalSince(started) / length)
      player.volume = Float(volume * cos(progress * Double.pi / 2))
      if progress >= 1 {
        timer.invalidate()
        if self?.player === player { self?.stop() }
      }
    }
    RunLoop.main.add(timer, forMode: .common)
    fadeTimer = timer
  }

  private func stop() {
    let settle = pending
    pending = nil
    settle?(false)
    timeout?.cancel()
    timeout = nil
    fadeTimer?.invalidate()
    fadeTimer = nil
    statusObservation = nil
    ready = false
    player?.pause()
    player = nil
  }
}
