import AVFoundation
import MediaToolbox
import os

/** Band centres in Hz and the filters' Q, the same as core's `EQ_FREQUENCIES` and `EQ_Q`. */
let eqFrequencies: [Double] = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
let eqBandCount = 10
let eqQ = 2.0.squareRoot()

/** A lock with a fixed address, shared by the JavaScript thread and the audio thread. */
final class EqLock {
  private let pointer: UnsafeMutablePointer<os_unfair_lock> = {
    let lock = UnsafeMutablePointer<os_unfair_lock>.allocate(capacity: 1)
    lock.initialize(to: os_unfair_lock())
    return lock
  }()

  deinit {
    pointer.deinitialize(count: 1)
    pointer.deallocate()
  }

  func lock() { os_unfair_lock_lock(pointer) }
  func unlock() { os_unfair_lock_unlock(pointer) }
  func tryLock() -> Bool { os_unfair_lock_trylock(pointer) }
}

/**
 * The curve JavaScript set last. The audio thread copies it out without waiting and without
 * touching a Swift array, so it never allocates or frees memory while rendering.
 */
final class EqSettings {
  static let shared = EqSettings()

  private let lock = EqLock()
  private var enabled = false
  private let gains = UnsafeMutablePointer<Double>.allocate(capacity: eqBandCount)
  private var preamp = 0.0
  private var generation = 0

  private init() {
    gains.initialize(repeating: 0, count: eqBandCount)
  }

  func update(enabled: Bool, gains new: [Double], preamp: Double) {
    lock.lock()
    for i in 0..<eqBandCount {
      let gain = i < new.count && new[i].isFinite ? new[i] : 0
      gains[i] = max(-12, min(12, gain))
    }
    self.enabled = enabled
    self.preamp = max(-24, min(12, preamp.isFinite ? preamp : 0))
    generation += 1
    lock.unlock()
  }

  /**
   * The audio thread's read: copies the gains into `into` and returns the rest when the curve is
   * newer than `generation`; nil while JavaScript is writing or nothing changed.
   */
  func tryCopy(
    into out: UnsafeMutablePointer<Double>, newerThan seen: Int
  ) -> (enabled: Bool, preamp: Double, generation: Int)? {
    guard lock.tryLock() else { return nil }
    defer { lock.unlock() }
    guard generation != seen else { return nil }
    out.update(from: gains, count: eqBandCount)
    return (enabled, preamp, generation)
  }
}

/** Levels in and out of the tap since the last read, for checking that it runs. */
final class EqStats {
  static let shared = EqStats()

  private let lock = EqLock()
  private var attached = 0
  private var frames = 0
  private var sampleRate = 0.0
  private var inSquares = 0.0
  private var outSquares = 0.0
  private var samples = 0
  private var enabled = false

  func didAttach() {
    lock.lock()
    attached += 1
    lock.unlock()
  }

  func add(frames count: Int, sampleRate rate: Double, inSquares i: Double, outSquares o: Double,
           samples n: Int, enabled on: Bool) {
    guard lock.tryLock() else { return }
    frames += count
    sampleRate = rate
    inSquares += i
    outSquares += o
    samples += n
    enabled = on
    lock.unlock()
  }

  func read() -> [String: Any] {
    lock.lock()
    defer {
      frames = 0
      inSquares = 0
      outSquares = 0
      samples = 0
      lock.unlock()
    }
    let db = { (squares: Double) -> Double in
      self.samples > 0 && squares > 0 ? 10 * log10(squares / Double(self.samples)) : -120
    }
    return [
      "attached": attached,
      "frames": frames,
      "sampleRate": sampleRate,
      "enabled": enabled,
      "inRmsDb": db(inSquares),
      "outRmsDb": db(outSquares),
    ]
  }
}

/** Per-item filter state; lives in the tap's storage from init to finalize. */
final class EqTapContext {
  var sampleRate = 44_100.0
  var ready = false
  var channels = 0
  var generation = -1
  var enabled = false
  var preamp: Double = 1
  /** b0, b1, b2, a1, a2 per band, normalised by a0; raw memory so the audio thread never allocates. */
  let coefficients = UnsafeMutablePointer<Double>.allocate(capacity: eqBandCount * 5)
  let active = UnsafeMutablePointer<Bool>.allocate(capacity: eqBandCount)
  /** The gains copied from EqSettings on the audio thread. */
  let gains = UnsafeMutablePointer<Double>.allocate(capacity: eqBandCount)
  /** z1, z2 per channel per band. */
  var state = UnsafeMutablePointer<Double>.allocate(capacity: 0)
  var stateCount = 0

  init() {
    coefficients.initialize(repeating: 0, count: eqBandCount * 5)
    active.initialize(repeating: false, count: eqBandCount)
    gains.initialize(repeating: 0, count: eqBandCount)
  }

  deinit {
    coefficients.deallocate()
    active.deallocate()
    gains.deallocate()
    state.deallocate()
  }

  func prepare(sampleRate: Double, channels: Int) {
    self.sampleRate = sampleRate
    self.channels = channels
    state.deallocate()
    stateCount = channels * eqBandCount * 2
    state = UnsafeMutablePointer<Double>.allocate(capacity: stateCount)
    state.initialize(repeating: 0, count: stateCount)
    generation = -1
    ready = true
  }

  /** Take the curve in `gains`; called on the audio thread, so nothing here allocates. */
  func apply(enabled on: Bool, preamp db: Double, generation: Int) {
    let wasEnabled = enabled
    self.generation = generation
    enabled = on
    preamp = pow(10, db / 20)
    for band in 0..<eqBandCount {
      let gain = gains[band]
      let centre = eqFrequencies[band]
      let wasActive = active[band]
      active[band] = gain != 0 && centre < sampleRate / 2
      guard active[band] else { continue }
      // A band coming back from 0 dB starts from silence, not from where it stopped.
      if !wasActive {
        for channel in 0..<channels {
          let s = state + (channel * eqBandCount + band) * 2
          s[0] = 0
          s[1] = 0
        }
      }
      // RBJ peaking filter.
      let a = pow(10, gain / 40)
      let w0 = 2 * Double.pi * centre / sampleRate
      let alpha = sin(w0) / (2 * eqQ)
      let cosw = cos(w0)
      let a0 = 1 + alpha / a
      coefficients[band * 5 + 0] = (1 + alpha * a) / a0
      coefficients[band * 5 + 1] = (-2 * cosw) / a0
      coefficients[band * 5 + 2] = (1 - alpha * a) / a0
      coefficients[band * 5 + 3] = (-2 * cosw) / a0
      coefficients[band * 5 + 4] = (1 - alpha / a) / a0
    }
    // Turning on starts from silence, not from a curve that played seconds ago.
    if enabled && !wasEnabled {
      state.update(repeating: 0, count: stateCount)
    }
  }
}

private func eqInit(
  tap: MTAudioProcessingTap,
  clientInfo: UnsafeMutableRawPointer?,
  storage: UnsafeMutablePointer<UnsafeMutableRawPointer?>
) {
  storage.pointee = clientInfo
}

private func eqFinalize(tap: MTAudioProcessingTap) {
  Unmanaged<EqTapContext>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).release()
}

private func eqPrepare(
  tap: MTAudioProcessingTap,
  maxFrames: CMItemCount,
  format: UnsafePointer<AudioStreamBasicDescription>
) {
  let context = Unmanaged<EqTapContext>.fromOpaque(MTAudioProcessingTapGetStorage(tap))
    .takeUnretainedValue()
  let asbd = format.pointee
  let isFloat = asbd.mFormatFlags & kAudioFormatFlagIsFloat != 0
  let nonInterleaved = asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0
  // AVFoundation hands taps 32-bit float, one buffer per channel; anything else passes through.
  guard isFloat, nonInterleaved, asbd.mBitsPerChannel == 32 else {
    context.ready = false
    return
  }
  context.prepare(sampleRate: asbd.mSampleRate, channels: Int(asbd.mChannelsPerFrame))
}

private func eqUnprepare(tap: MTAudioProcessingTap) {
  let context = Unmanaged<EqTapContext>.fromOpaque(MTAudioProcessingTapGetStorage(tap))
    .takeUnretainedValue()
  context.ready = false
}

private func eqProcess(
  tap: MTAudioProcessingTap,
  frameCount: CMItemCount,
  flags: MTAudioProcessingTapFlags,
  bufferList: UnsafeMutablePointer<AudioBufferList>,
  framesOut: UnsafeMutablePointer<CMItemCount>,
  flagsOut: UnsafeMutablePointer<MTAudioProcessingTapFlags>
) {
  guard
    MTAudioProcessingTapGetSourceAudio(tap, frameCount, bufferList, flagsOut, nil, framesOut)
      == noErr
  else { return }
  let context = Unmanaged<EqTapContext>.fromOpaque(MTAudioProcessingTapGetStorage(tap))
    .takeUnretainedValue()
  guard context.ready else { return }
  if let curve = EqSettings.shared.tryCopy(into: context.gains, newerThan: context.generation) {
    context.apply(enabled: curve.enabled, preamp: curve.preamp, generation: curve.generation)
  }
  let frames = Int(framesOut.pointee)
  let enabled = context.enabled
  let preamp = context.preamp
  let coefficients = context.coefficients
  let active = context.active
  let state = context.state
  var inSquares = 0.0
  var outSquares = 0.0
  var samples = 0
  let buffers = UnsafeMutableAudioBufferListPointer(bufferList)
  for (channel, buffer) in buffers.enumerated() where channel < context.channels {
    guard let data = buffer.mData?.assumingMemoryBound(to: Float.self) else { continue }
    let count = min(frames, Int(buffer.mDataByteSize) / MemoryLayout<Float>.size)
    samples += count
    for i in 0..<count {
      let input = Double(data[i])
      inSquares += input * input
      guard enabled else { continue }
      var x = input * preamp
      for band in 0..<eqBandCount where active[band] {
        let c = coefficients + band * 5
        let s = state + (channel * eqBandCount + band) * 2
        // Transposed direct form II.
        let y = c[0] * x + s[0]
        s[0] = c[1] * x - c[3] * y + s[1]
        s[1] = c[2] * x - c[4] * y
        x = y
      }
      data[i] = Float(x)
      outSquares += x * x
    }
  }
  if !enabled { outSquares = inSquares }
  EqStats.shared.add(
    frames: frames, sampleRate: context.sampleRate, inSquares: inSquares, outSquares: outSquares,
    samples: samples, enabled: context.enabled)
}

enum EqTap {
  /** Give one item an audio mix with the equalizer tap, once its audio track is known. */
  static func attach(to item: AVPlayerItem) {
    guard item.audioMix == nil else { return }
    item.asset.loadTracks(withMediaType: .audio) { tracks, _ in
      guard let track = tracks?.first else { return }
      DispatchQueue.main.async {
        guard item.audioMix == nil else { return }
        let context = Unmanaged.passRetained(EqTapContext())
        var callbacks = MTAudioProcessingTapCallbacks(
          version: kMTAudioProcessingTapCallbacksVersion_0,
          clientInfo: context.toOpaque(),
          init: eqInit,
          finalize: eqFinalize,
          prepare: eqPrepare,
          unprepare: eqUnprepare,
          process: eqProcess
        )
        var tap: MTAudioProcessingTap?
        let status = MTAudioProcessingTapCreate(
          kCFAllocatorDefault, &callbacks, kMTAudioProcessingTapCreationFlag_PostEffects, &tap)
        guard status == noErr, let tap else {
          context.release()
          return
        }
        let parameters = AVMutableAudioMixInputParameters(track: track)
        parameters.audioTapProcessor = tap
        let mix = AVMutableAudioMix()
        mix.inputParameters = [parameters]
        item.audioMix = mix
        EqStats.shared.didAttach()
      }
    }
  }
}

/**
 * react-native-track-player (through SwiftAudioEx) gives its one AVPlayer every new song with
 * `replaceCurrentItem(with:)`. Swapping that method for one that also attaches the tap puts the
 * equalizer on every song without changing RNTP.
 */
enum EqHook {
  private static let swap: Void = {
    guard
      let original = class_getInstanceMethod(
        AVPlayer.self, #selector(AVPlayer.replaceCurrentItem(with:))),
      let replacement = class_getInstanceMethod(
        AVPlayer.self, #selector(AVPlayer.renaissanceEqReplaceCurrentItem(with:)))
    else { return }
    method_exchangeImplementations(original, replacement)
  }()

  static func install() {
    _ = swap
  }
}

extension AVPlayer {
  @objc dynamic func renaissanceEqReplaceCurrentItem(with item: AVPlayerItem?) {
    // The implementations are exchanged: this calls AVPlayer's own method.
    renaissanceEqReplaceCurrentItem(with: item)
    if let item { EqTap.attach(to: item) }
  }
}
