// swift-tools-version:6.0
import PackageDescription

let package = Package(
  name: "RunweaveMarkdown",
  platforms: [.iOS(.v15)],
  products: [
    .library(name: "RunweaveMarkdown", targets: ["RunweaveMarkdown"])
  ],
  dependencies: [
    .package(url: "https://github.com/gonzalezreal/swift-markdown-ui", exact: "2.4.1"),
    .package(url: "https://github.com/braddschick/MermaidKit.git", exact: "26.0.1"),
    .package(url: "https://github.com/appstefan/HighlightSwift", exact: "1.2.0")
  ],
  targets: [
    .target(
      name: "RunweaveMarkdown",
      dependencies: [
        .product(name: "MarkdownUI", package: "swift-markdown-ui"),
        .product(name: "MermaidKit", package: "MermaidKit"),
        .product(name: "HighlightSwift", package: "HighlightSwift")
      ]
    )
  ],
  swiftLanguageModes: [.v5]
)
