import SwiftUI
import WatchKit

/**
 * The songs kept on the watch (F55): what is playing here, the collections the phone sent (tap to
 * play, swipe to remove), the room they take against the limit, and the limit itself.
 */
struct OnWatchView: View {
  @ObservedObject var library: WatchLibrary
  @ObservedObject var player: WatchPlayer
  let libraryChanged: () -> Void
  @State private var showPlayer = false

  var body: some View {
    NavigationStack {
      List {
        if let song = player.current {
          Section {
            Button {
              showPlayer = true
            } label: {
              VStack(alignment: .leading) {
                Text("watch.onWatch.nowPlaying").font(.footnote).foregroundStyle(.secondary)
                Text(song.title).lineLimit(1)
              }
            }
          }
        }
        routeNote
        if library.collections.isEmpty {
          VStack(alignment: .leading, spacing: 4) {
            Text("watch.onWatch.empty").font(.headline)
            Text("watch.onWatch.emptyBody").font(.footnote).foregroundStyle(.secondary)
          }
          .listRowBackground(Color.clear)
        } else {
          Section {
            ForEach(library.collections) { collection in
              row(collection)
            }
          }
        }
        Section {
          storage
          NavigationLink {
            LimitView(library: library, libraryChanged: libraryChanged)
          } label: {
            Text("watch.onWatch.limit")
          }
        }
      }
      .navigationTitle(Text("watch.mode.onWatch"))
      .navigationDestination(isPresented: $showPlayer) {
        LocalPlayingView(player: player)
      }
    }
  }

  @ViewBuilder
  private var routeNote: some View {
    if player.route == .refused {
      Text("watch.route.refused")
        .font(.footnote)
        .foregroundStyle(Color("danger"))
    }
  }

  private func row(_ collection: WatchCollection) -> some View {
    let waiting = library.waiting(in: collection)
    let here = collection.trackIds.count - waiting
    return Button {
      player.play(collection)
      showPlayer = here > 0
    } label: {
      VStack(alignment: .leading, spacing: 2) {
        Text(collection.title).lineLimit(2)
        if waiting > 0 {
          Text("watch.onWatch.receiving \(here) \(collection.trackIds.count)")
            .font(.footnote).foregroundStyle(.secondary)
        } else {
          Text("watch.onWatch.songs \(here)")
            .font(.footnote).foregroundStyle(.secondary)
        }
      }
    }
    .disabled(here == 0)
    .swipeActions {
      Button(role: .destructive) {
        let before = Set(library.songs(in: collection).map(\.trackId))
        library.remove(collection.id)
        player.removed(before.filter { library.song($0) == nil })
        libraryChanged()
      } label: {
        Label {
          Text("watch.onWatch.remove")
        } icon: {
          Image(systemName: "trash")
        }
      }
    }
  }

  private var storage: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text("watch.onWatch.storage \(bytes(library.used)) \(bytes(library.cap))")
        .font(.footnote)
      ProgressView(value: min(1, Double(library.used) / Double(max(1, library.cap))))
        .accessibilityHidden(true)
      if library.fullAt != nil {
        Text("watch.onWatch.full").font(.footnote).foregroundStyle(Color("danger"))
      }
    }
  }
}

/** The limit the songs on the watch may take. */
struct LimitView: View {
  @ObservedObject var library: WatchLibrary
  let libraryChanged: () -> Void

  var body: some View {
    List(WatchLibrary.caps, id: \.self) { cap in
      Button {
        library.setCap(cap)
        libraryChanged()
      } label: {
        HStack {
          Text(verbatim: bytes(cap))
          Spacer()
          if cap == library.cap {
            Image(systemName: "checkmark").accessibilityHidden(true)
          }
        }
      }
      .accessibilityAddTraits(cap == library.cap ? .isSelected : [])
    }
    .navigationTitle(Text("watch.onWatch.limit"))
  }
}

/** The system's Now Playing for the watch's own player, with its route button and the crown. */
struct LocalPlayingView: View {
  @ObservedObject var player: WatchPlayer

  var body: some View {
    VStack(spacing: 4) {
      WatchKit.NowPlayingView()
      if player.route == .refused {
        Text("watch.route.refused")
          .font(.footnote)
          .foregroundStyle(Color("danger"))
          .multilineTextAlignment(.center)
      }
    }
  }
}

private let byteFormatter: ByteCountFormatter = {
  let formatter = ByteCountFormatter()
  formatter.countStyle = .decimal
  // "0 KB", not "Zero KB".
  formatter.allowsNonnumericFormatting = false
  return formatter
}()

/** "120 MB", in the watch's language. */
func bytes(_ count: Int64) -> String {
  byteFormatter.string(fromByteCount: count)
}
