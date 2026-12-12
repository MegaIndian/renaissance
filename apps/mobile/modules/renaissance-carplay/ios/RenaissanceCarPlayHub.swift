import CarPlay
import UIKit

/// One row as JavaScript describes it (`CarRow` in core's `car.ts`, with the image as a URL).
struct CarRowSpec {
  let id: String
  let text: String
  let detail: String?
  let imageUrl: URL?
  let symbol: String?
  let disclosure: Bool
  let playing: Bool

  init(_ raw: [String: Any]) {
    id = raw["id"] as? String ?? ""
    text = raw["text"] as? String ?? ""
    detail = raw["detail"] as? String
    imageUrl = (raw["imageUrl"] as? String).flatMap(URL.init(string:))
    symbol = raw["symbol"] as? String
    disclosure = raw["disclosure"] as? Bool ?? false
    playing = raw["playing"] as? Bool ?? false
  }
}

/// A list as JavaScript describes it: a tab of the root tab bar or a pushed list.
struct CarListSpec {
  let id: String
  let title: String
  let symbol: String?
  let rows: [CarRowSpec]
  let emptyTitle: String?
  let emptyDetail: String?

  init(_ raw: [String: Any]) {
    id = raw["id"] as? String ?? ""
    title = raw["title"] as? String ?? ""
    symbol = raw["symbol"] as? String
    rows = (raw["rows"] as? [[String: Any]] ?? []).map(CarRowSpec.init)
    emptyTitle = raw["emptyTitle"] as? String
    emptyDetail = raw["emptyDetail"] as? String
  }
}

/**
 The CarPlay side of F52: holds the interface controller while the car is connected and turns the
 lists JavaScript sends into CarPlay templates. Every tap goes back to JavaScript as `onSelect`, so a
 row plays through the same player and queue as the phone. The Now Playing screen is CarPlay's own
 template, which reads what react-native-track-player puts in the system's now-playing info.
 */
@objc(RenaissanceCarPlayHub)
public final class RenaissanceCarPlayHub: NSObject, CPInterfaceControllerDelegate,
  CPNowPlayingTemplateObserver
{
  @objc public static let shared = RenaissanceCarPlayHub()

  /// Set by the module; events go nowhere until JavaScript has loaded it.
  var emit: ((String, [String: Any]) -> Void)?

  private var controller: CPInterfaceController?
  private var tabBar: CPTabBarTemplate?
  private var lists: [String: CPListTemplate] = [:]
  /// Tap completions held until JavaScript has acted, so CarPlay shows a spinner meanwhile.
  private var pending: [String: (token: Int, done: () -> Void)] = [:]
  private var nextToken = 0
  private let images = NSCache<NSURL, UIImage>()
  private var nowPlayingObserved = false

  // MARK: Connection (called by the app's CarPlay scene delegate)

  @objc public func connect(_ interfaceController: CPInterfaceController) {
    controller = interfaceController
    interfaceController.delegate = self
    if !nowPlayingObserved {
      CPNowPlayingTemplate.shared.add(self)
      nowPlayingObserved = true
    }
    // A placeholder root until JavaScript sends the tabs; CarPlay needs a root at once.
    let loading = CPListTemplate(title: "Renaissance", sections: [])
    interfaceController.setRootTemplate(loading, animated: false, completion: nil)
    emit?("onConnect", state())
  }

  @objc public func disconnect() {
    controller = nil
    tabBar = nil
    lists.removeAll()
    finishAll()
    emit?("onDisconnect", [:])
  }

  func state() -> [String: Any] {
    [
      "connected": controller != nil,
      "maxItems": CPListTemplate.maximumItemCount,
      "maxSections": CPListTemplate.maximumSectionCount,
      "maxTabs": CPTabBarTemplate.maximumTabCount,
      "depth": controller?.templates.count ?? 0,
    ]
  }

  // MARK: Templates

  /// The root tab bar. The same tab ids again update the tabs in place, keeping the tab shown.
  func setTabs(_ specs: [CarListSpec]) {
    guard let controller else { return }
    // The same tabs with the same titles update in place; a new title (another language) rebuilds.
    if let tabBar, tabBar.templates.compactMap(listId) == specs.map(\.id),
      tabBar.templates.map(\.tabTitle) == specs.map({ Optional($0.title) })
    {
      for spec in specs { update(spec) }
      return
    }
    for template in tabBar?.templates ?? [] {
      if let id = listId(template) { lists.removeValue(forKey: id) }
    }
    let templates = specs.map { spec -> CPListTemplate in
      let template = makeList(spec)
      template.tabTitle = spec.title
      if let symbol = spec.symbol { template.tabImage = UIImage(systemName: symbol) }
      return template
    }
    let bar = CPTabBarTemplate(templates: templates)
    tabBar = bar
    controller.setRootTemplate(bar, animated: false, completion: nil)
  }

  func push(_ spec: CarListSpec) {
    guard let controller else { return }
    if let shown = lists[spec.id], controller.templates.contains(where: { $0 === shown }) {
      update(spec)
      return
    }
    makeRoom(in: controller)
    controller.pushTemplate(makeList(spec), animated: true, completion: nil)
  }

  /// CarPlay allows an audio app five templates deep; a push past that goes from the root instead.
  private func makeRoom(in controller: CPInterfaceController) {
    if controller.templates.count >= Self.maxDepth {
      controller.popToRootTemplate(animated: false) { [weak self] _, _ in self?.prune() }
    }
  }

  private static let maxDepth = 5

  /// New rows for a list on screen (a tab or a pushed list); unknown ids are ignored.
  func update(_ spec: CarListSpec) {
    guard let template = lists[spec.id] else { return }
    template.updateSections([section(spec)])
    applyEmpty(spec, to: template)
  }

  func popToRoot() {
    controller?.popToRootTemplate(animated: false) { [weak self] _, _ in self?.prune() }
  }

  func showNowPlaying() {
    guard let controller else { return }
    let nowPlaying = CPNowPlayingTemplate.shared
    if controller.topTemplate === nowPlaying { return }
    if controller.templates.contains(where: { $0 === nowPlaying }) {
      controller.pop(to: nowPlaying, animated: true) { [weak self] _, _ in self?.prune() }
    } else {
      makeRoom(in: controller)
      controller.pushTemplate(nowPlaying, animated: true, completion: nil)
    }
  }

  func configureNowPlaying(upNextTitle: String) {
    let nowPlaying = CPNowPlayingTemplate.shared
    nowPlaying.upNextTitle = upNextTitle
    nowPlaying.isUpNextButtonEnabled = true
  }

  /// JavaScript has acted on a tap: CarPlay stops the row's spinner.
  func finish(_ key: String) {
    pending.removeValue(forKey: key)?.done()
  }

  /// Forgets every pushed list no longer in the stack: a pop of several levels only reports the top one.
  private func prune() {
    guard let controller else { return }
    for (id, template) in lists
    where template.tabTitle == nil && !controller.templates.contains(where: { $0 === template }) {
      lists.removeValue(forKey: id)
      emit?("onPop", ["listId": id])
    }
  }

  // MARK: Building

  private func makeList(_ spec: CarListSpec) -> CPListTemplate {
    let template = CPListTemplate(title: spec.title, sections: [section(spec)])
    template.userInfo = ["listId": spec.id]
    applyEmpty(spec, to: template)
    lists[spec.id] = template
    return template
  }

  private func applyEmpty(_ spec: CarListSpec, to template: CPListTemplate) {
    template.emptyViewTitleVariants = spec.emptyTitle.map { [$0] } ?? []
    template.emptyViewSubtitleVariants = spec.emptyDetail.map { [$0] } ?? []
  }

  private func section(_ spec: CarListSpec) -> CPListSection {
    CPListSection(items: spec.rows.map { item($0, in: spec.id) })
  }

  private func item(_ row: CarRowSpec, in listId: String) -> CPListItem {
    let placeholder = row.symbol.flatMap { UIImage(systemName: $0) }
    let cached = row.imageUrl.flatMap { images.object(forKey: $0 as NSURL) }
    let item = CPListItem(
      text: row.text,
      detailText: row.detail,
      image: cached ?? placeholder,
      accessoryImage: nil,
      accessoryType: row.disclosure ? .disclosureIndicator : .none
    )
    item.isPlaying = row.playing
    item.playingIndicatorLocation = .trailing
    item.userInfo = ["rowId": row.id]
    item.handler = { [weak self] _, completion in
      guard let self else { return completion() }
      let key = "\(listId)\n\(row.id)"
      self.pending.removeValue(forKey: key)?.done()
      self.nextToken += 1
      let token = self.nextToken
      self.pending[key] = (token, completion)
      // A tap JavaScript never answers still stops spinning; a later tap on the row keeps its own.
      DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
        guard let self, self.pending[key]?.token == token else { return }
        self.finish(key)
      }
      self.emit?("onSelect", ["listId": listId, "rowId": row.id])
    }
    if cached == nil, let url = row.imageUrl { load(url, into: item) }
    return item
  }

  private func load(_ url: URL, into item: CPListItem) {
    URLSession.shared.dataTask(with: url) { [weak self, weak item] data, _, _ in
      guard let data, let image = UIImage(data: data) else { return }
      DispatchQueue.main.async {
        self?.images.setObject(image, forKey: url as NSURL)
        item?.setImage(image)
      }
    }.resume()
  }

  private func listId(_ template: CPTemplate) -> String? {
    (template.userInfo as? [String: Any])?["listId"] as? String
  }

  private func finishAll() {
    let all = pending.values
    pending.removeAll()
    all.forEach { $0.done() }
  }

  // MARK: CPInterfaceControllerDelegate

  public func templateDidDisappear(_ aTemplate: CPTemplate, animated: Bool) {
    // A pushed list that left the stack (Back) is gone; a tab switching away is not.
    guard listId(aTemplate) != nil else { return }
    prune()
  }

  // MARK: CPNowPlayingTemplateObserver

  public func nowPlayingTemplateUpNextButtonTapped(_ nowPlayingTemplate: CPNowPlayingTemplate) {
    emit?("onUpNext", [:])
  }

  public func nowPlayingTemplateAlbumArtistButtonTapped(_ nowPlayingTemplate: CPNowPlayingTemplate) {}
}
