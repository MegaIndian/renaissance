import SwiftUI

/** The Renaissance watch app: a remote for the phone's player (F54). It plays nothing itself. */
@main
struct RenaissanceWatchApp: App {
  @StateObject private var model: RemoteModel
  private let link: PhoneLink

  init() {
    let link = PhoneLink()
    let model = RemoteModel(channel: link)
    link.model = model
    link.start()
    self.link = link
    _model = StateObject(wrappedValue: model)
  }

  var body: some Scene {
    WindowGroup {
      NowPlayingView(model: model)
    }
  }
}
