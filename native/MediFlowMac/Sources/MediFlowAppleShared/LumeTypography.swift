import CoreText
import SwiftUI

/// Local fonts are registered once per process, including previews and SwiftPM tests.
public enum LumeTypeRole: String, CaseIterable, Sendable {
    case recordPerson = "record-person"
    case recordZone = "record-zone"
    case recordIsland = "record-island"
    case recordRow = "record-row"
    case recordText = "record-text"
    case recordData = "record-data"
    case recordLabel = "record-label"
    case recordMeta = "record-meta"
    case code = "code"

    public enum Family: Equatable, Sendable {
        case sans
        case mono
    }

    public var family: Family {
        self == .code ? .mono : .sans
    }

    public var cssWeight: Int {
        switch self {
        case .recordPerson, .recordZone, .recordIsland, .recordRow, .recordLabel:
            return 600
        case .recordText, .recordData, .recordMeta, .code:
            return 400
        }
    }

    public var weight: Font.Weight {
        cssWeight == 600 ? .semibold : .regular
    }

    public var mobileSize: CGFloat {
        switch self {
        case .recordPerson: return 28
        case .recordZone: return 20
        case .recordIsland: return 17
        case .recordRow: return 17
        case .recordText: return 17
        case .recordData: return 15
        case .recordLabel: return 13
        case .recordMeta: return 13
        case .code: return 13
        }
    }

    public var relativeTextStyle: Font.TextStyle {
        switch self {
        case .recordPerson: return .title
        case .recordZone: return .title3
        case .recordIsland: return .headline
        case .recordRow: return .body
        case .recordText: return .body
        case .recordData: return .subheadline
        case .recordLabel: return .footnote
        case .recordMeta: return .footnote
        case .code: return .footnote
        }
    }
}

public enum LumeTypography {
    public static let headerCodeSize: CGFloat = 15

    private static let registered: Void = {
        #if os(macOS)
        let names = ["Newsreader-Variable", "IBMPlexMono-Regular"]
        #else
        let names = ["IBMPlexMono-Regular"]
        #endif
        for name in names {
            guard let url = Bundle.module.url(forResource: name, withExtension: "ttf") else {
                preconditionFailure("Missing bundled font: \(name)")
            }
            CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
        }
    }()

    #if os(macOS)
    public static func voice(_ size: CGFloat, relativeTo style: Font.TextStyle = .title) -> Font {
        _ = registered
        return .custom("Newsreader16pt-Regular", size: size, relativeTo: style)
    }
    #endif

    public static var code: Font {
        _ = registered
        #if os(macOS)
        return .custom("IBMPlexMono-Regular", size: 12, relativeTo: .caption)
        #else
        return .custom("IBMPlexMono-Regular", size: LumeTypeRole.code.mobileSize, relativeTo: LumeTypeRole.code.relativeTextStyle)
        #endif
    }

    public static var headerCode: Font {
        _ = registered
        return .custom("IBMPlexMono-Regular", size: headerCodeSize, relativeTo: .subheadline)
    }
}

private struct ScaledSystemRole: ViewModifier {
    @ScaledMetric private var size: CGFloat
    let weight: Font.Weight

    init(role: LumeTypeRole) {
        _size = ScaledMetric(wrappedValue: role.mobileSize, relativeTo: role.relativeTextStyle)
        weight = role.weight
    }

    func body(content: Content) -> some View {
        content.font(.system(size: size, weight: weight)).monospacedDigit()
    }
}

private struct InkRegister: ViewModifier {
    #if os(macOS)
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 13.5
    #else
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = LumeTypeRole.recordText.mobileSize
    #endif
    let weight: Font.Weight
    func body(content: Content) -> some View { content.font(.system(size: size, weight: weight)).monospacedDigit() }
}

#if os(macOS)
private struct InkVoice: ViewModifier {
    let size: CGFloat
    let style: Font.TextStyle

    func body(content: Content) -> some View {
        content.font(LumeTypography.voice(size, relativeTo: style))
    }
}
#endif

public extension View {
    @ViewBuilder
    func lumeRole(_ role: LumeTypeRole) -> some View {
        if role.family == .mono {
            font(LumeTypography.code).monospacedDigit()
        } else {
            modifier(ScaledSystemRole(role: role))
        }
    }

    func lumeRole(_ role: LumeTypeRole, mac: Font) -> some View {
        #if os(macOS)
        font(mac)
        #else
        lumeRole(role)
        #endif
    }

    func lumeHeaderCode() -> some View {
        font(LumeTypography.headerCode).monospacedDigit()
    }

    func inkRegister(weight: Font.Weight = .regular) -> some View { modifier(InkRegister(weight: weight)) }

    #if os(macOS)
    func inkVoice(_ size: CGFloat = 26, relativeTo style: Font.TextStyle = .title) -> some View {
        modifier(InkVoice(size: size, style: style))
    }
    #endif
}

#if os(macOS)
public extension Text {
    func lumeRole(_ role: LumeTypeRole, mac: Font) -> Text { font(mac) }
}
#endif

extension ShapeStyle where Self == AnyShapeStyle {
    static var recordSecondary: AnyShapeStyle {
        #if os(macOS)
        AnyShapeStyle(.secondary)
        #else
        AnyShapeStyle(PlatformColors.secondaryInk)
        #endif
    }

    static var recordTertiary: AnyShapeStyle {
        #if os(macOS)
        AnyShapeStyle(.tertiary)
        #else
        .recordSecondary
        #endif
    }
}

public extension View {
    func inkWorkspaceTitle(_ title: String) -> some View { navigationTitle(title) }
}
