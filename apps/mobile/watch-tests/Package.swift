// swift-tools-version:5.9
// The watch remote's view model, tested on the Mac (F54): `swift test` in this folder. The sources
// are the watch target's own `Model` folder, linked here, so the tests run against the shipped code.
import PackageDescription

let package = Package(
  name: "WatchRemote",
  platforms: [.macOS(.v13)],
  targets: [
    .target(name: "WatchRemote", path: "Sources/WatchRemote"),
    .testTarget(
      name: "WatchRemoteTests",
      dependencies: ["WatchRemote"],
      path: "Tests/WatchRemoteTests",
      resources: [.copy("protocol.json")]
    ),
  ]
)
