#if os(iOS)
import SwiftUI

enum MobileChartV2Radius {
    static let window: CGFloat = 24
    static let panel: CGFloat = 18
    static let island: CGFloat = 14
    static let row: CGFloat = 10
    static let badge: CGFloat = 8
}

struct MobileChartV2Palette {
    let scheme: ColorScheme

    var canvas: Color { color(0xE4E7EC, 0x0D0F12) }
    var panel: Color { color(0xFFFFFF, 0x17191E) }
    var island: Color { color(0xF3F4F6, 0x1F2228) }
    var tray: Color { color(0xF0F2F4, 0x101216) }
    var liftedIsland: Color { color(0xFFFFFF, 0x1F2228) }
    var line: Color { color(0x141828, 0xFFFFFF).opacity(scheme == .dark ? 0.10 : 0.09) }
    var ink: Color { color(0x14161A, 0xECEEF1) }
    var secondary: Color { color(0x4D5562, 0xA9AFB9) }
    var accent: Color { color(0x2450B4, 0x8CABF7) }
    var onAccent: Color { color(0xFFFFFF, 0x0B1220) }
    var changed: Color { color(0xE3EBFA, 0x1C273D) }
    var changedLine: Color { color(0xBCCBE8, 0x364566) }
    var warning: Color { color(0x8A4A0C, 0xEFA662) }
    var warningFill: Color { color(0xFBEBD9, 0x33281E) }
    var allergy: Color { color(0xB0271F, 0xFF8E84) }
    var allergyFill: Color { color(0xFBE8E6, 0x3A2321) }
    var care: Color { color(0x1C6A43, 0x74D1A2) }
    var careFill: Color { color(0xE2F1E9, 0x1B2F26) }
    var draft: Color { color(0x6A7280, 0x8A93A0) }
    var glassFallback: Color { color(0xF3F4F7, 0x17191D) }

    private func color(_ day: UInt32, _ graphite: UInt32) -> Color {
        let rgb = scheme == .dark ? graphite : day
        return Color(red: Double((rgb >> 16) & 255) / 255,
                     green: Double((rgb >> 8) & 255) / 255,
                     blue: Double(rgb & 255) / 255)
    }
}

enum MobileChartV2Role {
    case patient, zone, island, item, prose, action, value, label, metadata, code

    var font: Font {
        switch self {
        case .patient: .title.weight(.semibold)
        case .zone: .title2.weight(.semibold)
        case .island: .title3.weight(.semibold)
        case .item: .body.weight(.semibold)
        case .prose: .body
        case .action: .subheadline.weight(.medium)
        case .value: .subheadline
        case .label: .footnote.weight(.semibold)
        case .metadata: .footnote
        case .code: .footnote.weight(.medium)
        }
    }
}

extension View {
    func mobileChartRole(_ role: MobileChartV2Role) -> some View {
        font(role.font).monospacedDigit()
    }

    func mobileChartPanel() -> some View {
        modifier(MobileChartV2Surface(kind: .panel))
    }

    func mobileChartTray() -> some View {
        modifier(MobileChartV2Surface(kind: .tray))
    }

    func mobileChartIsland(raised: Bool = false, changed: Bool = false) -> some View {
        modifier(MobileChartV2Surface(kind: .island(raised, changed)))
    }

    func mobileChartGlass() -> some View {
        modifier(MobileChartV2Surface(kind: .glass))
    }
}

private struct MobileChartV2Surface: ViewModifier {
    enum Kind {
        case panel, tray, island(Bool, Bool), glass
    }

    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    let kind: Kind

    func body(content: Content) -> some View {
        let palette = MobileChartV2Palette(scheme: scheme)
        switch kind {
        case .panel:
            let shape = RoundedRectangle(cornerRadius: MobileChartV2Radius.panel)
            content.background {
                shape.fill(palette.panel)
                    .shadow(color: .black.opacity(scheme == .dark ? 0.35 : 0.12), radius: 10, y: 4)
            }
            .overlay { shape.strokeBorder(palette.line).allowsHitTesting(false) }
        case .tray:
            let shape = RoundedRectangle(cornerRadius: MobileChartV2Radius.window)
            content.background(palette.tray, in: shape)
                .overlay { shape.strokeBorder(palette.line).allowsHitTesting(false) }
        case .island(let raised, let changed):
            let shape = RoundedRectangle(cornerRadius: MobileChartV2Radius.island)
            content.background(changed ? palette.changed : raised ? palette.liftedIsland : palette.island, in: shape)
                .overlay { shape.strokeBorder(changed ? palette.changedLine : palette.line).allowsHitTesting(false) }
        case .glass:
            let shape = Capsule()
            content.background {
                if reduceTransparency {
                    shape.fill(palette.glassFallback)
                } else {
                    shape.fill(.regularMaterial)
                }
            }
            .overlay { shape.strokeBorder(palette.line).allowsHitTesting(false) }
            .shadow(color: .black.opacity(0.12), radius: 8, y: 3)
        }
    }
}

struct MobileChartV2IslandTitle: View {
    @Environment(\.colorScheme) private var scheme
    let title: String
    let symbol: String
    var metadata: String? = nil

    var body: some View {
        let palette = MobileChartV2Palette(scheme: scheme)
        HStack(alignment: .center, spacing: 9) {
            Image(systemName: symbol)
                .mobileChartRole(.action)
                .foregroundStyle(palette.secondary)
                .frame(width: 32, height: 32)
                .background(palette.panel, in: Circle())
                .accessibilityHidden(true)
            Text(title).mobileChartRole(.island).accessibilityAddTraits(.isHeader)
            if let metadata {
                Text(metadata).mobileChartRole(.metadata).foregroundStyle(palette.secondary)
            }
        }
        .foregroundStyle(palette.ink)
    }
}

struct MobileChartV2Badge: View {
    let text: String
    var symbol: String? = nil
    let ink: Color
    let fill: Color

    var body: some View {
        HStack(spacing: 5) {
            if let symbol { Image(systemName: symbol).accessibilityHidden(true) }
            Text(text)
        }
        .mobileChartRole(.label)
        .foregroundStyle(ink)
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(fill, in: RoundedRectangle(cornerRadius: MobileChartV2Radius.badge))
    }
}
struct MobileChartV2PatientFlags: View {
    @Environment(\.colorScheme) private var scheme
    let allergies: [String]
    let allergiesUnavailable: Bool
    let isADI: Bool

    var body: some View {
        let palette = MobileChartV2Palette(scheme: scheme)
        VStack(alignment: .leading, spacing: 5) {
            if allergiesUnavailable {
                Label("Allergie non disponibili", systemImage: "lock.fill")
                    .mobileChartRole(.metadata)
                    .foregroundStyle(palette.secondary)
                    .accessibilityIdentifier("patient-allergies-unavailable")
            } else {
                ForEach(allergies.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }, id: \.self) { allergy in
                    MobileChartV2Badge(text: "Allergia: \(allergy)", symbol: "exclamationmark.triangle.fill",
                        ink: palette.allergy, fill: palette.allergyFill)
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("patient-allergy-pill")
                }
            }
            if isADI {
                MobileChartV2Badge(text: "ADI attiva", ink: palette.care, fill: palette.careFill)
            }
        }
    }
}
#endif
