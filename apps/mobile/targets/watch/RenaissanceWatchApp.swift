import SwiftUI

/**
 * The Renaissance watch app: a remote for the phone's player (F54) and a player of its own for the
 * songs the phone sent (F55). The person switches between the two with a swipe.
 */
@main
struct RenaissanceWatchApp: App {
  @StateObject private var model: RemoteModel
  @StateObject private var library: WatchLibrary
  @StateObject private var player: WatchPlayer
  private let link: PhoneLink
  private let reports: PlayReportQueue

  init() {
    let link = PhoneLink()
    let model = RemoteModel(channel: link)
    let files = DiskFiles()
    let library = WatchLibrary(files: files)
    let reports = PlayReportQueue(store: DefaultsReports())
    let player = WatchPlayer(library: library, files: files, reports: reports)
    player.onPlayRecorded = { [weak link] in link?.sendPlays() }
    link.model = model
    link.library = library
    link.reports = reports
    link.start()
    self.link = link
    self.reports = reports
    _model = StateObject(wrappedValue: model)
    _library = StateObject(wrappedValue: library)
    _player = StateObject(wrappedValue: player)
  }

  var body: some Scene {
    WindowGroup {
      ModeView(model: model, library: library, player: player) {
        link.publishLibrary()
      }
    }
  }
}
