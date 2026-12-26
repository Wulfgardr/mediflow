import Foundation
import XCTest
@testable import MediFlowAppleShared

final class LumeLinguaUnicaParityTests: XCTestCase {
    private var repositoryRoot: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }

    private struct WebRoleSpec: Equatable {
        let weight: Int
        let sizePx: Double
        let family: LumeTypeRole.Family
    }

    private func parseWebTypeRoles() throws -> [String: WebRoleSpec] {
        let file = repositoryRoot.appendingPathComponent("scripts/check-type-scale.mjs")
        let source = try String(contentsOf: file, encoding: .utf8)
        guard let start = source.range(of: "export const TYPE_ROLES = Object.freeze({"),
              let end = source.range(of: "});", range: start.upperBound..<source.endIndex) else {
            XCTFail("TYPE_ROLES non trovato in scripts/check-type-scale.mjs")
            return [:]
        }
        let body = String(source[start.upperBound..<end.lowerBound])
        let pattern = try NSRegularExpression(
            pattern: #"(?:'([^']+)'|([a-z-]+))\s*:\s*'(\d+)\s+([\d.]+)rem/[^']*\s+(var\(--lume-font-[a-z]+\)|var\(--font-registro\)[^']*)'"#
        )
        var parsed: [String: WebRoleSpec] = [:]
        for line in body.components(separatedBy: .newlines) {
            let range = NSRange(line.startIndex..., in: line)
            guard let match = pattern.firstMatch(in: line, range: range) else { continue }
            let nameRange = match.range(at: 1).location != NSNotFound ? match.range(at: 1) : match.range(at: 2)
            let name = String(line[Range(nameRange, in: line)!])
            let weight = Int(line[Range(match.range(at: 3), in: line)!]) ?? 0
            let rem = Double(line[Range(match.range(at: 4), in: line)!]) ?? 0
            let fontStack = String(line[Range(match.range(at: 5), in: line)!])
            let family: LumeTypeRole.Family = fontStack.contains("monospace") || fontStack.contains("--font-registro") ? .mono : .sans
            parsed[name] = WebRoleSpec(weight: weight, sizePx: (rem * 16.0).rounded(), family: family)
        }
        return parsed
    }

    func testSwiftTypeRolesMatchWebTypeRolesFamilyWeightAndOrder() throws {
        let webRoles = try parseWebTypeRoles()
        XCTAssertFalse(webRoles.isEmpty)

        for role in LumeTypeRole.allCases {
            let web = try XCTUnwrap(webRoles[role.rawValue], "Ruolo \(role.rawValue) mancante in TYPE_ROLES")
            XCTAssertEqual(role.family, web.family, "Famiglia diversa per \(role.rawValue)")
            XCTAssertEqual(role.cssWeight, web.weight, "Peso diverso per \(role.rawValue)")
            XCTAssertGreaterThanOrEqual(Double(role.mobileSize), web.sizePx, "Corpo iOS minore del web per \(role.rawValue)")
        }

        let ordered: [LumeTypeRole] = [
            .recordPerson, .recordZone, .recordIsland, .recordRow,
            .recordText, .recordData, .recordLabel, .recordMeta, .code,
        ]
        for (larger, smaller) in zip(ordered, ordered.dropFirst()) {
            let webLarger = try XCTUnwrap(webRoles[larger.rawValue])
            let webSmaller = try XCTUnwrap(webRoles[smaller.rawValue])
            XCTAssertGreaterThanOrEqual(webLarger.sizePx, webSmaller.sizePx)
            XCTAssertGreaterThanOrEqual(larger.mobileSize, smaller.mobileSize,
                                        "Ordine rotto tra \(larger.rawValue) e \(smaller.rawValue)")
            if webLarger.sizePx > webSmaller.sizePx && !(larger == .recordIsland && smaller == .recordRow) {
                XCTAssertGreaterThan(larger.mobileSize, smaller.mobileSize,
                                     "Contrasto di grandezza perso tra \(larger.rawValue) e \(smaller.rawValue)")
            }
        }
        XCTAssertGreaterThan(LumeTypography.headerCodeSize, LumeTypeRole.code.mobileSize)
    }

    func testIOSSourcesContainNoSerifOrHardcodedFontsOrManualChartHex() throws {
        let roots = [
            repositoryRoot.appendingPathComponent("native/MediFlowMac/Sources"),
            repositoryRoot.appendingPathComponent("native/MediFlowAppleApp/Sources"),
        ]
        var offenders: [String] = []
        var scanned = 0

        for root in roots {
            let enumerator = FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil)
            while let url = enumerator?.nextObject() as? URL {
                guard url.pathExtension == "swift" else { continue }
                scanned += 1
                let source = try String(contentsOf: url, encoding: .utf8)
                offenders += try Self.iosViolations(in: source, fileName: url.lastPathComponent)
            }
        }

        XCTAssertGreaterThan(scanned, 50)
        XCTAssertEqual(offenders, [], "Violazioni R13 nel codice iPhone/iPad:\n" + offenders.joined(separator: "\n"))
    }

    func testIOSGuardRejectsEveryKnownWayAroundTheRoles() throws {
        let rejected = [
            #"Text("Stabile").font(.largeTitle).fontDesign(.serif)"#,
            #"Text("Stabile").lumeRole(.recordZone).fontDesign(.serif)"#,
            #"Text("Stabile").font(.caption)"#,
            "font(.caption.weight(.semibold))",
            #"Text("Stabile").font("#,
            #"Text("Stabile").environment(\.font, .title)"#,
            "let title: Font = .title",
            "Font.custom(\"Georgia\", size: 20)",
            "content.font(isShort ? .callout : .body)",
            "descriptor.withDesign(.serif)",
            "Text(name).foregroundStyle(.secondary)",
            "Text(name).foregroundStyle(isOld ? .secondary : .primary)",
            "Text(name).foregroundStyle(Color.secondary)",
            "Text(name).foregroundColor(.secondary)",
        ]
        for line in rejected {
            XCTAssertEqual(try Self.iosViolations(in: line, fileName: "Prova.swift").count, 1, line)
            let macOnly = "#if os(macOS)\n\(line)\n#endif"
            XCTAssertEqual(try Self.iosViolations(in: macOnly, fileName: "Prova.swift"), [], line)
        }
        for line in ["Text(name).lumeRole(.recordRow, mac: .body)", "Text(name).foregroundStyle(.recordSecondary)",
                     "Text(name).foregroundStyle(palette.secondary)"] {
            XCTAssertEqual(try Self.iosViolations(in: line, fileName: "Prova.swift"), [], line)
        }
    }

    private static func iosViolations(in source: String, fileName: String) throws -> [String] {
        let isTypography = fileName == "LumeTypography.swift"
        let rules: [(String, String)] = [
            (#"(?i)Newsreader|\.inkVoice\(|LumeTypography\.voice\(|design:\s*\.serif|\.fontDesign\(|withDesign\("#,
             "carattere con grazie vietato su iOS"),
            (isTypography ? #"(?!)"# : #"(?<!func )(?<![A-Za-z])font\((?!for:|LumeTypography\.)|\\\.font\b|(?<![A-Za-z])Font\.|:\s*Font\b|\.system\(\s*size:|\.custom\(|design:\s*\.monospaced|\.monospaced\(\)"#,
             "carattere fuori dai ruoli su iOS"),
            (isTypography ? #"(?!)"# : #"foreground(Style|Color)\([^)]*(?<!palette)\.(secondary|tertiary)\b"#,
             "grigio di sistema al posto del token su iOS"),
            (fileName == "MobileChartV2.swift" ? #"color\(\s*0x[0-9A-Fa-f]+"# : #"(?!)"#,
             "colore esadecimale scritto a mano"),
        ]
        let patterns = try rules.map { (try NSRegularExpression(pattern: $0.0), $0.1) }
        return iosActiveLines(in: source).compactMap { number, line in
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if ["//", "/*", "*"].contains(where: trimmed.hasPrefix) { return nil }
            let range = NSRange(line.startIndex..., in: line)
            guard let rule = patterns.first(where: { $0.0.firstMatch(in: line, range: range) != nil }) else { return nil }
            return "\(fileName):\(number): \(rule.1) -> \(trimmed)"
        }
    }

    private enum CompileBranch {
        case iosOnly
        case macOnly
        case other
    }

    private struct CompileFrame {
        let branch: CompileBranch
        var inElse = false

        var isActiveOnIOS: Bool {
            switch branch {
            case .iosOnly: return !inElse
            case .macOnly: return inElse
            case .other: return true
            }
        }
    }

    private static func iosActiveLines(in source: String) -> [(Int, String)] {
        var stack: [CompileFrame] = []
        var result: [(Int, String)] = []
        for (index, line) in source.components(separatedBy: .newlines).enumerated() {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("#if ") {
                let condition = String(trimmed.dropFirst(4)).trimmingCharacters(in: .whitespaces)
                let branch: CompileBranch
                if condition == "os(macOS)" || condition == "canImport(AppKit)" {
                    branch = .macOnly
                } else if condition == "os(iOS)" || condition == "!os(macOS)" || condition == "canImport(UIKit)" {
                    branch = .iosOnly
                } else {
                    branch = .other
                }
                stack.append(CompileFrame(branch: branch))
                continue
            }
            if trimmed.hasPrefix("#elseif ") {
                if !stack.isEmpty {
                    let condition = String(trimmed.dropFirst(8)).trimmingCharacters(in: .whitespaces)
                    let branch: CompileBranch = (condition == "os(iOS)" || condition == "!os(macOS)" || condition == "canImport(UIKit)") ? .iosOnly
                        : (condition == "os(macOS)" || condition == "canImport(AppKit)") ? .macOnly : .other
                    stack[stack.count - 1] = CompileFrame(branch: branch)
                }
                continue
            }
            if trimmed == "#else" {
                if !stack.isEmpty { stack[stack.count - 1].inElse = true }
                continue
            }
            if trimmed.hasPrefix("#endif") {
                if !stack.isEmpty { stack.removeLast() }
                continue
            }
            if stack.allSatisfy(\.isActiveOnIOS) {
                result.append((index + 1, line))
            }
        }
        return result
    }
}
