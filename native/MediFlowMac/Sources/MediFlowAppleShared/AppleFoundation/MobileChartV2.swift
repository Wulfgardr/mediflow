#if os(iOS)
import SwiftUI

enum MobileChartV2Radius {
    static let island = LumeGeometry.planeRadius
    static let row = LumeGeometry.controlRadius
}

struct MobileChartV2Palette {
    let scheme: ColorScheme

    var register: LumeRegisterPalette { LumePalette.palette(for: scheme, isGuardia: false) }
    var canvas: Color { register.canvas }
    var panel: Color { register.field }
    var liftedIsland: Color { register.field }
    var line: Color { register.rule }
    var border: Color { register.strongRule }
    var ink: Color { register.inkPrimary }
    var secondary: Color { register.inkMuted }
    var accent: Color { register.minerale }
    var onAccent: Color { register.thresholdInk }
    var changed: Color { color(0xE3EBFA, 0x1C273D) }
    var changedLine: Color { color(0xBCCBE8, 0x364566) }
    var warning: Color { color(0x8A4A0C, 0xEFA662) }
    var warningFill: Color { color(0xFBEBD9, 0x33281E) }
    var allergy: Color { color(0xB0271F, 0xFF8E84) }
    var allergyFill: Color { color(0xFBE8E6, 0x3A2321) }
    var care: Color { color(0x1C6A43, 0x74D1A2) }
    var careFill: Color { color(0xE2F1E9, 0x1B2F26) }
    var draft: Color { register.pencil }
    var glassFallback: Color { register.field }

    private func color(_ day: UInt32, _ graphite: UInt32) -> Color {
        let rgb = scheme == .dark ? graphite : day
        return Color(red: Double((rgb >> 16) & 255) / 255,
                     green: Double((rgb >> 8) & 255) / 255,
                     blue: Double(rgb & 255) / 255)
    }
}

enum MobileChartV2Role {
    case patient, zone, item, action, value, label, metadata, code

    var font: Font {
        switch self {
        case .patient: .title.weight(.bold)
        case .zone: .title2.weight(.semibold)
        case .item: .body.weight(.semibold)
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

    func mobileChartIsland(changed: Bool = false) -> some View {
        modifier(MobileChartV2Surface(kind: .island(changed: changed)))
    }

    func mobileChartGlass() -> some View {
        modifier(MobileChartV2Surface(kind: .glass))
    }
}

private struct MobileChartV2Surface: ViewModifier {
    enum Kind {
        case island(changed: Bool), glass
    }

    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    let kind: Kind

    func body(content: Content) -> some View {
        let palette = MobileChartV2Palette(scheme: scheme)
        switch kind {
        case .island(let changed):
            let shape = RoundedRectangle(cornerRadius: MobileChartV2Radius.island, style: .continuous)
            content.background(changed ? palette.changed : palette.liftedIsland, in: shape)
                .overlay {
                    if contrast == .increased {
                        shape.strokeBorder(changed ? palette.changedLine : palette.border).allowsHitTesting(false)
                    }
                }
        case .glass:
            let shape = Capsule()
            if #available(iOS 26, *), !reduceTransparency {
                content.glassEffect(.regular, in: shape)
            } else {
                content.background(palette.glassFallback, in: shape)
                    .overlay { shape.strokeBorder(palette.border).allowsHitTesting(false) }
            }
        }
    }
}

struct MobileChartV2IslandTitle: View {
    @Environment(\.colorScheme) private var scheme
    let title: String
    var metadata: String? = nil

    var body: some View {
        let palette = MobileChartV2Palette(scheme: scheme)
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title).font(.headline).accessibilityAddTraits(.isHeader)
            if let metadata {
                Text(metadata).mobileChartRole(.value).foregroundStyle(palette.secondary)
            }
        }
        .foregroundStyle(palette.ink)
        .padding(.horizontal, 4)
    }
}

struct MobileChartV2Rows<Item: Identifiable, Row: View>: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.displayScale) private var displayScale
    let items: [Item]
    @ViewBuilder let row: (Item) -> Row

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(items) { item in
                row(item)
                    .frame(maxWidth: .infinity, minHeight: LumeGeometry.rowHeight, alignment: .leading)
                    .padding(.vertical, 8)
                if item.id != items.last?.id {
                    Rectangle().fill(MobileChartV2Palette(scheme: scheme).line).frame(height: 1 / displayScale)
                }
            }
        }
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
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(fill, in: Capsule())
    }
}

struct MobileChartV2Flow: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = rows(in: proposal.width ?? .infinity, subviews: subviews)
        return CGSize(width: rows.map(\.width).max() ?? 0,
                      height: rows.map(\.height).reduce(0, +) + spacing * CGFloat(max(0, rows.count - 1)))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in rows(in: bounds.width, subviews: subviews) {
            var x = bounds.minX
            for index in row.indices {
                let size = subviews[index].sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
                subviews[index].place(at: CGPoint(x: x, y: y + (row.height - size.height) / 2),
                                      proposal: ProposedViewSize(width: bounds.width, height: nil))
                x += size.width + spacing
            }
            y += row.height + spacing
        }
    }

    private struct Row {
        var indices: [Int] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func rows(in width: CGFloat, subviews: Subviews) -> [Row] {
        var rows = [Row()]
        for index in subviews.indices {
            let size = subviews[index].sizeThatFits(ProposedViewSize(width: width, height: nil))
            let extended = rows[rows.count - 1].width + (rows[rows.count - 1].indices.isEmpty ? 0 : spacing) + size.width
            if extended > width, !rows[rows.count - 1].indices.isEmpty {
                rows.append(Row(indices: [index], width: size.width, height: size.height))
            } else {
                rows[rows.count - 1].indices.append(index)
                rows[rows.count - 1].width = extended
                rows[rows.count - 1].height = max(rows[rows.count - 1].height, size.height)
            }
        }
        return rows
    }
}
struct MobileChartV2PatientFlags: View {
    @Environment(\.colorScheme) private var scheme
    let allergies: [String]
    let allergiesUnavailable: Bool
    let isADI: Bool
    var horizontal = false

    var body: some View {
        if horizontal {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) { flags }
            }
            .scrollBounceBehavior(.basedOnSize)
        } else {
            MobileChartV2Flow { flags }
        }
    }

    @ViewBuilder
    private var flags: some View {
        let palette = MobileChartV2Palette(scheme: scheme)
        let recorded = allergies.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        if allergiesUnavailable {
            Label("Allergie non disponibili", systemImage: "lock.fill")
                .mobileChartRole(.metadata)
                .foregroundStyle(palette.secondary)
                .accessibilityIdentifier("patient-allergies-unavailable")
        } else if recorded.isEmpty {
            Text("Nessuna allergia registrata")
                .mobileChartRole(.metadata)
                .foregroundStyle(palette.secondary)
                .accessibilityIdentifier("patient-allergies-empty")
        } else {
            ForEach(recorded, id: \.self) { allergy in
                MobileChartV2Badge(text: "Allergia: \(allergy)", symbol: "exclamationmark.triangle.fill",
                    ink: palette.allergy, fill: palette.allergyFill)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("patient-allergy-pill")
            }
        }
        if isADI {
            MobileChartV2Badge(text: "ADI", ink: palette.care, fill: palette.careFill)
                .accessibilityLabel("Assistenza domiciliare integrata")
                .accessibilityIdentifier("patient-adi-badge")
        }
    }
}
#endif
