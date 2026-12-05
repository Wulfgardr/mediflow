#!/usr/bin/env swift
/* @Codex */
import CoreGraphics
import Foundation
import ImageIO
import Vision

private let schemaVersion = "mediflow.apple_vision_ocr.v2"
private let maximumInputBytes = 16 * 1024 * 1024
private let maximumOutputBytes = 8 * 1024 * 1024
private let maximumEnvelopeBytes = maximumOutputBytes + 4096
private let maximumGeometryLines = 4_000
private let maximumGeometryTextBytes = 512 * 1024
private let maximumDimensionPixels = 4096
private let maximumPixelCount = 12_000_000
private let imageTypes: Set<String> = [
    "public.jpeg", "public.png", "public.tiff", "public.heic", "public.heif",
    "com.microsoft.bmp", "com.compuserve.gif", "org.webmproject.webp",
]

private func emit(_ value: [String: Any], exitCode: Int32) -> Never {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else { exit(70) }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0a]))
    exit(exitCode)
}

private func deny(_ reason: String, exitCode: Int32 = 1) -> Never {
    emit([
        "engine": "apple_vision",
        "error": reason,
        "ok": false,
        "schemaVersion": schemaVersion,
    ], exitCode: exitCode)
}

private func boundedStandardInput() -> Data? {
    var input = Data()
    do {
        while let chunk = try FileHandle.standardInput.read(upToCount: 64 * 1024), !chunk.isEmpty {
            guard input.count + chunk.count <= maximumInputBytes else { return nil }
            input.append(chunk)
        }
        return input
    } catch {
        return nil
    }
}

private func rasterImage(_ data: Data) -> (CGImage, CGImagePropertyOrientation?)? {
    guard let source = CGImageSourceCreateWithData(data as CFData, [
        kCGImageSourceShouldCache: false,
    ] as CFDictionary), CGImageSourceGetCount(source) == 1,
    let type = CGImageSourceGetType(source), imageTypes.contains(type as String),
    let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
    let width = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
    let height = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
    width > 0, height > 0, width <= maximumDimensionPixels, height <= maximumDimensionPixels,
    width.multipliedReportingOverflow(by: height).overflow == false,
    width * height <= maximumPixelCount,
    let image = CGImageSourceCreateImageAtIndex(source, 0, [
        kCGImageSourceShouldCacheImmediately: true,
    ] as CFDictionary),
    image.width > 0, image.height > 0,
    image.width <= maximumDimensionPixels, image.height <= maximumDimensionPixels,
    image.width * image.height <= maximumPixelCount else { return nil }
    guard image.width == width, image.height == height else { return (image, nil) }
    guard let rawOrientation = properties[kCGImagePropertyOrientation] else { return (image, .up) }
    guard let value = rawOrientation as? NSNumber, let rawValue = UInt32(exactly: value.doubleValue) else {
        return (image, nil)
    }
    return (image, CGImagePropertyOrientation(rawValue: rawValue))
}

private func visibleBounds(_ rect: CGRect, _ orientation: CGImagePropertyOrientation?) -> [Double]? {
    let left = rect.minX
    let right = rect.maxX
    let top = 1 - rect.maxY
    let bottom = 1 - rect.minY
    guard [left, right, top, bottom].allSatisfy(\.isFinite),
          0 <= left, left < right, right <= 1, 0 <= top, top < bottom, bottom <= 1 else { return nil }
    let edges: (CGFloat, CGFloat, CGFloat, CGFloat)
    switch orientation {
    case .up?: edges = (left, top, right, bottom)
    case .upMirrored?: edges = (1 - right, top, 1 - left, bottom)
    case .down?: edges = (1 - right, 1 - bottom, 1 - left, 1 - top)
    case .downMirrored?: edges = (left, 1 - bottom, right, 1 - top)
    case .leftMirrored?: edges = (top, left, bottom, right)
    case .right?: edges = (1 - bottom, left, 1 - top, right)
    case .rightMirrored?: edges = (1 - bottom, 1 - right, 1 - top, 1 - left)
    case .left?: edges = (top, 1 - right, bottom, 1 - left)
    default: return nil
    }
    return [Double(edges.0), Double(edges.1), Double(edges.2 - edges.0), Double(edges.3 - edges.1)]
}

private func recognize(_ image: CGImage, orientation: CGImagePropertyOrientation?) throws
    -> (text: String, confidence: Double, lineBounds: [[Double]?]?) {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    request.recognitionLanguages = ["it-IT", "en-US"]
    try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])

    let observations = (request.results ?? []).sorted { left, right in
        let verticalDistance = abs(left.boundingBox.midY - right.boundingBox.midY)
        return verticalDistance > 0.01
            ? left.boundingBox.midY > right.boundingBox.midY
            : left.boundingBox.minX < right.boundingBox.minX
    }
    var lines: [String] = []
    var lineBounds: [[Double]?] = []
    var confidenceTotal = 0.0
    for observation in observations {
        guard let candidate = observation.topCandidates(1).first else { continue }
        let line = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !line.isEmpty else { continue }
        lines.append(line)
        if lineBounds.count < maximumGeometryLines {
            lineBounds.append(line.contains("\n") ? nil : visibleBounds(observation.boundingBox, orientation))
        }
        confidenceTotal += Double(candidate.confidence)
    }
    let text = lines.joined(separator: "\n")
    let hasGeometry = lines.count == lineBounds.count && text.lengthOfBytes(using: .utf8) <= maximumGeometryTextBytes
        && !lines.contains(where: { $0.contains("\n") }) && lineBounds.contains(where: { $0 != nil })
    return (text, lines.isEmpty ? 0 : confidenceTotal / Double(lines.count), hasGeometry ? lineBounds : nil)
}

guard CommandLine.arguments.count == 1 else { deny("invalid_arguments", exitCode: 64) }
guard let input = boundedStandardInput(), !input.isEmpty else { deny("invalid_or_oversized_input") }
guard let (image, orientation) = rasterImage(input) else { deny("unsupported_or_oversized_image") }

do {
    let result = try recognize(image, orientation: orientation)
    guard !result.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { deny("empty_output", exitCode: 2) }
    guard result.text.lengthOfBytes(using: .utf8) <= maximumOutputBytes else { deny("output_limit", exitCode: 3) }
    var output: [String: Any] = [
        "avgConfidence": result.confidence,
        "engine": "apple_vision",
        "ok": true,
        "schemaVersion": schemaVersion,
        "lineBounds": result.lineBounds?.map { $0 as Any? ?? NSNull() } as Any? ?? NSNull(),
        "text": result.text,
    ]
    guard let encoded = try? JSONSerialization.data(withJSONObject: output, options: [.sortedKeys]) else {
        deny("recognition_failed", exitCode: 4)
    }
    if encoded.count >= maximumEnvelopeBytes {
        output["lineBounds"] = NSNull()
        guard let textOnly = try? JSONSerialization.data(withJSONObject: output, options: [.sortedKeys]),
              textOnly.count < maximumEnvelopeBytes else { deny("output_limit", exitCode: 3) }
        FileHandle.standardOutput.write(textOnly)
    } else {
        FileHandle.standardOutput.write(encoded)
    }
    FileHandle.standardOutput.write(Data([0x0a]))
    exit(0)
} catch {
    deny("recognition_failed", exitCode: 4)
}
