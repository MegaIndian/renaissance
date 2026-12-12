import SwiftUI

/**
 * The remote's one screen (F54): the song, its artwork and progress, previous / play-pause / next,
 * the heart, and the player volume on the Digital Crown. Before the phone has answered, or with
 * nothing playing, it says what to do on the iPhone instead.
 */
struct NowPlayingView: View {
  @ObservedObject var model: RemoteModel
  @State private var crown: Double = 1

  var body: some View {
    if let song = model.nowPlaying {
      player(song)
    } else {
      waiting
    }
  }

  private var waiting: some View {
    VStack(spacing: 8) {
      Image(systemName: "iphone")
        .font(.title2)
        .foregroundStyle(.secondary)
        .accessibilityHidden(true)
      Text(waitingTitle)
        .font(.headline)
        .multilineTextAlignment(.center)
      if model.heardFromPhone {
        Text("watch.startOnPhone")
          .font(.footnote)
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.center)
      }
    }
    .padding(.horizontal, 4)
  }

  private var waitingTitle: LocalizedStringKey {
    if model.heardFromPhone { return "watch.nothingPlaying" }
    return model.reachable ? "watch.lookingForPhone" : "watch.openPhone"
  }

  private func player(_ song: NowPlaying) -> some View {
    VStack(spacing: 6) {
      HStack(spacing: 8) {
        artwork(song.artwork)
          .frame(width: 36, height: 36)
          .clipShape(RoundedRectangle(cornerRadius: 6))
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 0) {
          Text(song.title).font(.headline).lineLimit(1)
          Text(song.artist).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
        }
        Spacer(minLength: 0)
      }
      .accessibilityElement(children: .combine)

      TimelineView(.periodic(from: .now, by: 1)) { context in
        ProgressView(value: song.progress(at: context.date))
          .accessibilityLabel(Text("watch.progress"))
          .accessibilityValue(
            Text(
              "watch.elapsed \(clock(song.position(at: context.date))) \(clock(song.duration))"))
      }

      HStack(spacing: 6) {
        control("backward.fill", label: "watch.previous", enabled: song.hasPrevious) {
          model.previous()
        }
        control(
          song.playing ? "pause.fill" : "play.fill",
          label: song.playing ? "watch.pause" : "watch.play",
          enabled: true
        ) {
          model.togglePlay()
        }
        control("forward.fill", label: "watch.next", enabled: song.hasNext) {
          model.next()
        }
      }

      HStack {
        Button {
          model.toggleLike()
        } label: {
          Image(systemName: song.liked ? "heart.fill" : "heart")
            .foregroundStyle(song.liked ? Color.accentColor : Color.primary)
        }
        .buttonStyle(.plain)
        .frame(minWidth: 44, minHeight: 32)
        .accessibilityLabel(Text(song.liked ? "watch.unlike" : "watch.like"))
        Spacer()
        Label {
          Text(verbatim: "\(Int((model.volume * 100).rounded())) %")
        } icon: {
          Image(systemName: "speaker.wave.2.fill")
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("watch.volume"))
        .accessibilityValue(Text(verbatim: "\(Int((model.volume * 100).rounded())) %"))
        .accessibilityAdjustableAction { direction in
          let step = direction == .increment ? 0.1 : -0.1
          model.crownChanged(to: model.volume + step)
        }
      }

      if model.phoneDidNotAnswer {
        Text("watch.noAnswer")
          .font(.footnote)
          .foregroundStyle(Color("danger"))
          .multilineTextAlignment(.center)
      }
    }
    .focusable()
    .digitalCrownRotation(
      $crown, from: 0, through: 1, by: 0.02, sensitivity: .low, isContinuous: false,
      isHapticFeedbackEnabled: true
    )
    .onChange(of: crown) { _, value in model.crownChanged(to: value) }
    .onReceive(model.$volume) { volume in
      if abs(volume - crown) > 0.0005 { crown = volume }
    }
  }

  @ViewBuilder
  private func artwork(_ data: Data?) -> some View {
    if let data, let image = UIImage(data: data) {
      Image(uiImage: image).resizable().scaledToFill()
    } else {
      ZStack {
        Color.secondary.opacity(0.25)
        Image(systemName: "music.note").foregroundStyle(.secondary)
      }
    }
  }

  private func control(
    _ symbol: String, label: LocalizedStringKey, enabled: Bool, action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      Image(systemName: symbol).font(.title3).frame(maxWidth: .infinity, minHeight: 32)
    }
    .disabled(!enabled)
    .accessibilityLabel(Text(label))
  }

  private func clock(_ seconds: Double) -> String {
    let total = max(0, Int(seconds.rounded(.down)))
    return String(format: "%d:%02d", total / 60, total % 60)
  }
}
