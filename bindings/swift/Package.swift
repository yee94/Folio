// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "Folio",
    platforms: [
        .iOS(.v15),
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
