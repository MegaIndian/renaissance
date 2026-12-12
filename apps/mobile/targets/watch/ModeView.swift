import SwiftUI

/**
 * Two pages, swiped between (F55): "Remote" controls the iPhone (F54), "On watch" plays the songs
 * kept on the watch. The page last used comes back when the app opens.
 */
struct ModeView: View {
  enum Mode: String {
    case remote
    case onWatch
  }

  @ObservedObject var model: RemoteModel
  @ObservedObject var library: WatchLibrary
  @ObservedObject var player: WatchPlayer
  /** The library changed on the watch (a removal, a new limit): tell the phone. */
  let libraryChanged: () -> Void
  @AppStorage("renaissance.watch.mode") private var mode = Mode.remote.rawValue

  var body: some View {
    TabView(selection: $mode) {
      NavigationStack {
        NowPlayingView(model: model)
          .navigationTitle(Text("watch.mode.remote"))
      }
      .tag(Mode.remote.rawValue)
      OnWatchView(library: library, player: player, libraryChanged: libraryChanged)
        .tag(Mode.onWatch.rawValue)
    }
    .tabViewStyle(.page)
  }
}
