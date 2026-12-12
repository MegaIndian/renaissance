import ExpoModulesCore

/// JavaScript's handle on the CarPlay screen (F52). Template work runs on the main queue.
public class RenaissanceCarPlayModule: Module {
  public func definition() -> ModuleDefinition {
    Name("RenaissanceCarPlay")

    Events("onConnect", "onDisconnect", "onSelect", "onPop", "onUpNext")

    OnStartObserving { [weak self] in
      DispatchQueue.main.async {
        RenaissanceCarPlayHub.shared.emit = { name, body in self?.sendEvent(name, body) }
      }
    }

    OnStopObserving {
      DispatchQueue.main.async { RenaissanceCarPlayHub.shared.emit = nil }
    }

    AsyncFunction("state") { () -> [String: Any] in
      RenaissanceCarPlayHub.shared.state()
    }.runOnQueue(.main)

    AsyncFunction("setTabs") { (tabs: [[String: Any]]) in
      RenaissanceCarPlayHub.shared.setTabs(tabs.map(CarListSpec.init))
    }.runOnQueue(.main)

    AsyncFunction("pushList") { (list: [String: Any]) in
      RenaissanceCarPlayHub.shared.push(CarListSpec(list))
    }.runOnQueue(.main)

    AsyncFunction("updateList") { (list: [String: Any]) in
      RenaissanceCarPlayHub.shared.update(CarListSpec(list))
    }.runOnQueue(.main)

    AsyncFunction("popToRoot") {
      RenaissanceCarPlayHub.shared.popToRoot()
    }.runOnQueue(.main)

    AsyncFunction("showNowPlaying") {
      RenaissanceCarPlayHub.shared.showNowPlaying()
    }.runOnQueue(.main)

    AsyncFunction("configureNowPlaying") { (upNextTitle: String) in
      RenaissanceCarPlayHub.shared.configureNowPlaying(upNextTitle: upNextTitle)
    }.runOnQueue(.main)

    AsyncFunction("finishSelect") { (listId: String, rowId: String) in
      RenaissanceCarPlayHub.shared.finish("\(listId)\n\(rowId)")
    }.runOnQueue(.main)
  }
}
