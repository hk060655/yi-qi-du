import AppKit
import Foundation
import ImageIO
import PDFKit
import Vision

struct ScannedPage: Encodable {
    let text: String
    let image: String
}

enum ScanError: LocalizedError {
    case unreadable
    case tooManyPages
    var errorDescription: String? {
        switch self {
        case .unreadable: return "无法打开这个书页文件。请试试 JPG、PNG、HEIC 或未加密的 PDF。"
        case .tooManyPages: return "每本书最多导入 24 页，请先选择要读的页面。"
        }
    }
}

func recognize(_ image: CGImage) throws -> String {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["en-US"]
    try VNImageRequestHandler(cgImage: image).perform([request])
    return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
}

func scanPage(_ image: CGImage, text: String? = nil) throws -> ScannedPage {
    let words = try text ?? recognize(image)
    guard let jpg = NSBitmapImageRep(cgImage: image).representation(using: .jpeg, properties: [.compressionFactor: 0.72]) else {
        throw ScanError.unreadable
    }
    return ScannedPage(text: String(words.prefix(3000)), image: jpg.base64EncodedString())
}

func scanFile(_ url: URL, asPDF: Bool) throws -> [ScannedPage] {
    if asPDF {
        guard let document = PDFDocument(url: url), !document.isLocked, document.pageCount > 0 else {
            throw ScanError.unreadable
        }
        guard document.pageCount <= 24 else { throw ScanError.tooManyPages }
        return try (0..<document.pageCount).map { index in
            guard let page = document.page(at: index) else { throw ScanError.unreadable }
            let bounds = page.bounds(for: .cropBox)
            guard bounds.width > 0, bounds.height > 0 else { throw ScanError.unreadable }
            let scale = 1500 / max(bounds.width, bounds.height)
            let thumbnail = page.thumbnail(of: NSSize(width: bounds.width * scale, height: bounds.height * scale), for: .cropBox)
            guard let image = thumbnail.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
                throw ScanError.unreadable
            }
            let documentText = page.string?.trimmingCharacters(in: .whitespacesAndNewlines)
            return try scanPage(image, text: documentText?.isEmpty == false ? documentText : nil)
        }
    }

    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 1600
          ] as CFDictionary) else {
        throw ScanError.unreadable
    }
    return [try scanPage(image)]
}

do {
    let pages = try scanFile(URL(fileURLWithPath: CommandLine.arguments[1]), asPDF: CommandLine.arguments[2] == "pdf")
    FileHandle.standardOutput.write(try JSONEncoder().encode(pages))
} catch {
    FileHandle.standardError.write(Data(error.localizedDescription.utf8))
    exit(1)
}
