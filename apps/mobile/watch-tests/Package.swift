// swift-tools-version:5.9
// The watch's view models and the phone's send queue, tested on the Mac (F54, F55): `swift test` in
// this folder. The sources are the watch target's own `Model` folder and the phone module's `Queue`
// folder, linked here, so the tests run against the shipped code.
import PackageDescription

let package = Package(
  name: "WatchRemote",
  platforms: [.macOS(.v13)],
  targets: [
    .target(name: "WatchRemote", path: "Sources/WatchRemote"),
    .target(name: "PhoneSend", path: "Sources/PhoneSend"),
    .testTarget(
      name: "WatchRemoteTests",
      dependencies: ["WatchRemote"],
      path: "Tests/WatchRemoteTests",
      resources: [.copy("protocol.json")]
    ),
    .testTarget(
      name: "PhoneSendTests",
      dependencies: ["PhoneSend"],
      path: "Tests/PhoneSendTests"
    ),
  ]
)
