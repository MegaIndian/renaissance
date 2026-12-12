import Combine
import Foundation

/**
 * The songs kept on the watch (F55, ADR 0040): what the phone sent ("Send to watch"), grouped as the
 * person sent them (a song, an album, a playlist), within a storage cap the person picks on the watch.
 * The files themselves are behind `LibraryFiles`, so this builds and is tested on the Mac.
 */

/** One song file on the watch. */
struct WatchSong: Codable, Equatable {
  var trackId: String
  var title: String
  var artist: String
  var album: String
  /** Seconds. */
  var duration: Double
  /** The file's name in the library folder. */
  var file: String
  var bytes: Int64
  /** The phone's opaque id for the account that sent it; a play is reported only for that account. */
  var account: String
}

/** A song, album or playlist the person sent, in the order sent; its songs may still be on the way. */
struct WatchCollection: Codable, Equatable, Identifiable {
  enum Kind: String, Codable { case song, album, playlist }

  /** `kind:id` (an album and a playlist can share a server id space). */
  var id: String
  var kind: Kind
  var title: String
  var subtitle: String
  var trackIds: [String]
  var addedAt: Date
}

/** Where the library's files and index live; a folder on the watch, memory in tests. */
protocol LibraryFiles: AnyObject {
  func loadIndex() -> Data?
  func saveIndex(_ data: Data)
  /** Move a received file into the library under `name`; its size in bytes. */
  func importFile(from url: URL, named name: String) throws -> Int64
  func deleteFile(named name: String)
}

/** What became of a file the phone sent. */
enum ReceiveResult: Equatable {
  case added
  /** The song is on the watch already; the copy is dropped. */
  case duplicate
  /** It does not fit under the cap; dropped, and the phone is told through the summary. */
  case full
  /** The file's description was not one this app understands. */
  case invalid
  case failed
}

@MainActor
final class WatchLibrary: ObservableObject {
  nonisolated static let megabyte: Int64 = 1_000_000
  /** The caps the person can choose, and the one a new watch starts with. */
  nonisolated static let caps: [Int64] = [250, 500, 1_000, 2_000, 4_000].map { $0 * megabyte }
  nonisolated static let defaultCap: Int64 = 1_000 * megabyte

  private struct Index: Codable {
    var songs: [String: WatchSong] = [:]
    var collections: [WatchCollection] = []
    var cap: Int64 = WatchLibrary.defaultCap
    /** The last time a file was refused for room; the phone shows it. */
    var fullAt: Date?
    /** Songs refused (no room, or the move failed): not counted as still on their way. */
    var refused: Set<String>?
  }

  @Published private var index: Index
  private let files: LibraryFiles

  init(files: LibraryFiles) {
    self.files = files
    if let data = files.loadIndex(), let saved = try? JSONDecoder().decode(Index.self, from: data) {
      index = saved
    } else {
      index = Index()
    }
  }

  var collections: [WatchCollection] { index.collections }
  var cap: Int64 { index.cap }
  var used: Int64 { index.songs.values.reduce(0) { $0 + $1.bytes } }
  var songCount: Int { index.songs.count }
  var fullAt: Date? { index.fullAt }

  func song(_ trackId: String) -> WatchSong? { index.songs[trackId] }

  /** The songs of a collection that are on the watch, in order. */
  func songs(in collection: WatchCollection) -> [WatchSong] {
    collection.trackIds.compactMap { index.songs[$0] }
  }

  /** How many of a collection's songs are still on their way (not here, not refused). */
  func waiting(in collection: WatchCollection) -> Int {
    let refused = index.refused ?? []
    return collection.trackIds.filter { index.songs[$0] == nil && !refused.contains($0) }.count
  }

  /**
   * The phone's list for a collection (sent before its files). It can also come after some of them:
   * the list then sets the order, and songs already here stay.
   */
  func receiveManifest(_ message: [String: Any]) {
    guard let collection = Self.collection(from: message["collection"]) else { return }
    upsert(collection, replacingOrder: true)
    save()
  }

  /** A file from the phone with its description; the file is moved in or deleted. */
  func receiveFile(at url: URL, metadata: [String: Any]) -> ReceiveResult {
    let named: [String: Any] = [
      "id": metadata["collectionId"] ?? "", "kind": metadata["collectionKind"] ?? "",
      "title": metadata["collectionTitle"] ?? "", "subtitle": metadata["collectionSubtitle"] ?? "",
    ]
    guard let song = Self.song(from: metadata), let collection = Self.collection(from: named) else {
      files.deleteFile(at: url)
      return .invalid
    }
    let result = store(song, from: url)
    switch result {
    case .added, .duplicate:
      index.refused?.remove(song.trackId)
      upsert(collection, replacingOrder: false, adding: song.trackId)
    case .full, .failed:
      index.refused = (index.refused ?? []).union([song.trackId])
    case .invalid:
      break
    }
    save()
    return result
  }

  /** Keep the file under the cap, or drop it. Does not save. */
  private func store(_ song: WatchSong, from url: URL) -> ReceiveResult {
    if index.songs[song.trackId] != nil {
      files.deleteFile(at: url)
      return .duplicate
    }
    if used + song.bytes > cap {
      files.deleteFile(at: url)
      index.fullAt = Date()
      return .full
    }
    var stored = song
    stored.file = "\(Self.safeName(song.trackId)).\(Self.safeExtension(song.file))"
    do {
      stored.bytes = try files.importFile(from: url, named: stored.file)
    } catch {
      files.deleteFile(at: url)
      return .failed
    }
    if used + stored.bytes > cap {
      files.deleteFile(named: stored.file)
      index.fullAt = Date()
      return .full
    }
    index.songs[stored.trackId] = stored
    return .added
  }

  /** Remove a collection; a song another collection still holds stays. */
  func remove(_ collectionId: String) {
    guard let removed = index.collections.first(where: { $0.id == collectionId }) else { return }
    index.collections.removeAll { $0.id == collectionId }
    let kept = Set(index.collections.flatMap(\.trackIds))
    for trackId in removed.trackIds where !kept.contains(trackId) {
      if let song = index.songs.removeValue(forKey: trackId) { files.deleteFile(named: song.file) }
    }
    index.fullAt = nil
    index.refused = nil
    save()
  }

  /** A smaller cap than what is kept is allowed: nothing is deleted, new songs wait for room. */
  func setCap(_ cap: Int64) {
    guard cap > 0 else { return }
    index.cap = cap
    if used < cap { index.fullAt = nil }
    save()
  }

  /** What the phone needs to know before it sends: room and what is here already. */
  func summary() -> [String: Any] {
    var summary: [String: Any] = [
      "v": RemoteCommand.version,
      "kind": "library",
      "used": used,
      "cap": cap,
      "trackIds": Array(index.songs.keys).sorted(),
    ]
    if let fullAt = index.fullAt { summary["fullAt"] = Int64(fullAt.timeIntervalSince1970 * 1000) }
    return summary
  }

  private func upsert(_ incoming: WatchCollection, replacingOrder: Bool, adding trackId: String? = nil) {
    if let at = index.collections.firstIndex(where: { $0.id == incoming.id }) {
      var existing = index.collections[at]
      existing.title = incoming.title
      existing.subtitle = incoming.subtitle
      if replacingOrder {
        // The list wins; a song that came before it and is not on it stays at the end.
        let listed = Set(incoming.trackIds)
        existing.trackIds = incoming.trackIds + existing.trackIds.filter { !listed.contains($0) }
      }
      if let trackId, !existing.trackIds.contains(trackId) { existing.trackIds.append(trackId) }
      index.collections[at] = existing
    } else {
      var added = incoming
      if !replacingOrder { added.trackIds = [] }
      if let trackId, !added.trackIds.contains(trackId) { added.trackIds.append(trackId) }
      // Newest first, as the person sent them.
      index.collections.insert(added, at: 0)
    }
  }

  private func save() {
    if let data = try? JSONEncoder().encode(index) { files.saveIndex(data) }
    objectWillChange.send()
  }

  // MARK: Reading the phone's messages

  static func collection(from value: Any?) -> WatchCollection? {
    guard let raw = value as? [String: Any],
      let id = raw["id"] as? String, !id.isEmpty, id.count <= 220,
      let kind = (raw["kind"] as? String).flatMap(WatchCollection.Kind.init(rawValue:))
    else { return nil }
    let trackIds = (raw["trackIds"] as? [String] ?? []).filter(isTrackId)
    return WatchCollection(
      id: "\(kind.rawValue):\(id)", kind: kind, title: raw["title"] as? String ?? "",
      subtitle: raw["subtitle"] as? String ?? "", trackIds: Array(trackIds.prefix(2_000)),
      addedAt: Date())
  }

  static func song(from metadata: [String: Any]) -> WatchSong? {
    guard (metadata["v"] as? NSNumber)?.intValue == RemoteCommand.version,
      metadata["kind"] as? String == "song",
      let trackId = metadata["trackId"] as? String, isTrackId(trackId)
    else { return nil }
    return WatchSong(
      trackId: trackId,
      title: metadata["title"] as? String ?? "",
      artist: metadata["artist"] as? String ?? "",
      album: metadata["album"] as? String ?? "",
      duration: (metadata["duration"] as? NSNumber)?.doubleValue ?? 0,
      file: metadata["ext"] as? String ?? "mp3",
      bytes: (metadata["bytes"] as? NSNumber)?.int64Value ?? 0,
      account: metadata["account"] as? String ?? "")
  }

  /** A server item id (Jellyfin: 32 hex digits): ASCII letters, digits and dashes, up to 64. */
  static func isTrackId(_ id: String) -> Bool {
    !id.isEmpty && id.count <= 64
      && id.unicodeScalars.allSatisfy {
        $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "-")
      }
  }

  /** A file name from a server id: letters, digits, dash and underscore only. */
  static func safeName(_ id: String) -> String {
    let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
    let cleaned = String(id.unicodeScalars.filter { allowed.contains($0) && $0.isASCII })
    return cleaned.isEmpty ? "song" : String(cleaned.prefix(80))
  }

  /** The audio types the watch plays; anything else is named `.mp3` (what the phone asked for). */
  static func safeExtension(_ ext: String) -> String {
    let lower = ext.lowercased()
    return ["mp3", "m4a", "aac", "mp4", "m4b"].contains(lower) ? lower : "mp3"
  }
}

extension LibraryFiles {
  /** Drop a received file that is not kept (it is still in the system's inbox). */
  func deleteFile(at url: URL) {
    try? FileManager.default.removeItem(at: url)
  }
}
