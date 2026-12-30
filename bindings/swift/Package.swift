// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "Folio",
    platforms: [
        // Blood 0.0.28 emits iOS arm64 / ios-sim-arm64 objects targeting iOS 17.4+.
        .iOS("17.4"),
        .macOS(.v13),
    ],
    products: [
        .library(
            name: "Folio",
            targets: ["Folio"]
        ),
    ],
    targets: [
        .target(
            name: "CFolio",
            path: "Sources/CFolio",
            publicHeadersPath: "include"
        ),
        .target(
            name: "Folio",
            dependencies: ["CFolio"],
            path: "Sources/Folio"
        ),
        .testTarget(
            name: "FolioTests",
            dependencies: ["Folio"],
            path: "Tests/FolioTests"
        ),
    ]
)
