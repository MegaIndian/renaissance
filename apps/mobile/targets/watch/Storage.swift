import Foundation

/**
 * Where the watch keeps what the phone sent (F55): the song files and the library's index in
 * Application Support (kept by the system, not purged like Caches), excluded from backups.
 */
final class DiskFiles: LibraryFiles {
  let folder: URL
  private let indexURL: URL

  init() {
    let base =
      FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? FileManager.default.temporaryDirectory
    folder = base.appendingPathComponent("Songs", isDirectory: true)
    indexURL = base.appendingPathComponent("library.json")
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    var excluded = folder
    try? excluded.setResourceValues(values)
  }

  func url(of name: String) -> URL {
    folder.appendingPathComponent(name)
  }

  func loadIndex() -> Data? {
    try? Data(contentsOf: indexURL)
  }

  func saveIndex(_ data: Data) {
    try? data.write(to: indexURL, options: .atomic)
  }

  func importFile(from url: URL, named name: String) throws -> Int64 {
    let target = self.url(of: name)
    try? FileManager.default.removeItem(at: target)
    // WatchConnectivity deletes the received file when the delegate call returns: move it now.
    try FileManager.default.moveItem(at: url, to: target)
    let size = try FileManager.default.attributesOfItem(atPath: target.path)[.size] as? NSNumber
    return size?.int64Value ?? 0
  }

  func deleteFile(named name: String) {
    try? FileManager.default.removeItem(at: url(of: name))
  }
}

/** The plays waiting for the phone, in the app's defaults. */
final class DefaultsReports: ReportStore {
  private let key = "renaissance.watch.plays"

  func load() -> Data? {
    UserDefaults.standard.data(forKey: key)
  }

  func save(_ data: Data) {
    UserDefaults.standard.set(data, forKey: key)
  }
}
