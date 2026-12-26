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
    var accent: Color { LumePalette.recordColor(.accent, using: register) }
    var onAccent: Color { register.thresholdInk }
    var changed: Color { LumePalette.recordColor(.change, using: register) }
    var changedLine: Color { LumePalette.recordColor(.changeRule, using: register) }
    var warning: Color { LumePalette.tint(for: .attention, using: register) }
    var warningFill: Color { LumePalette.field(for: .attention, using: register) }
    var allergy: Color { LumePalette.tint(for: .critical, using: register) }
    var allergyFill: Color { LumePalette.field(for: .critical, using: register) }
    var care: Color { LumePalette.tint(for: .positive, using: register) }
    var careFill: Color { LumePalette.field(for: .positive, using: register) }
    var draft: Color { register.pencil }
    var segmentedTrack: Color {
        LumePalette.recordColor(scheme == .dark ? .panel : .tray, using: register)
    }
    var segmentedSelected: Color { LumePalette.recordColor(.island, using: register) }
    var segmentedRule: Color { LumePalette.recordColor(.islandRule, using: register) }
    var trayRule: Color { LumePalette.recordColor(.trayRule, using: register) }
}

enum MobileChartV2Role {
    case zone, item, action, value, label, metadata, code

    var typeRole: LumeTypeRole {
        switch self {
        case .zone: .recordZone
        case .item: .recordRow
        case .action: .recordData
        case .value: .recordData
        case .label: .recordLabel
        case .metadata: .recordMeta
        case .code: .recordMeta
        }
    }
}

extension View {
    @ViewBuilder
    func mobileChartRole(_ role: MobileChartV2Role) -> some View {
        if role == .action {
            lumeRole(.recordData).fontWeight(.semibold)
        } else {
            lumeRole(role.typeRole)
        }
    }

    func mobileChartIsland(changed: Bool = false) -> some View {
        modifier(MobileChartV2Surface(changed: changed))
    }
}

private struct MobileChartV2Surface: ViewModifier {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast
    let changed: Bool

    func body(content: Content) -> some View {
        let palette = MobileChartV2Palette(scheme: scheme)
        let shape = RoundedRectangle(cornerRadius: MobileChartV2Radius.island, style: .continuous)
        content.background(changed ? palette.changed : palette.liftedIsland, in: shape)
            .overlay {
                if contrast == .increased {
                    shape.strokeBorder(changed ? palette.changedLine : palette.border).allowsHitTesting(false)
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
            Text(title).lumeRole(.recordIsland).accessibilityAddTraits(.isHeader)
            if let metadata {
                Text(metadata).lumeRole(.recordMeta).foregroundStyle(palette.secondary)
            }
        }
        .foregroundStyle(palette.ink)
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
        .lumeRole(.recordLabel)
        .foregroundStyle(ink)
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(fill, in: RoundedRectangle(cornerRadius: LumeGeometry.badgeRadius, style: .continuous))
    }
}

struct MobileSegmentedNavigation<Item: Identifiable & Hashable>: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @Environment(\.appleReduceMotionOverride) private var reduceMotionOverride
    @Namespace private var selectedSegment
    @State private var segmentsWidth: CGFloat = .infinity

    let items: [Item]
    let current: Item
    let title: (Item) -> String
    var spokenTitle: ((Item) -> String)? = nil
    var itemIdentifier: ((Item) -> String)? = nil
    let accessibilityLabelText: String
    let accessibilityIdentifierText: String
    let onSelect: (Item) -> Void

    var body: some View {
        let palette = MobileChartV2Palette(scheme: scheme)
        let reduceMotion = AppleAppearanceStore.shouldReduceMotion(
            systemReduceMotion: systemReduceMotion,
            override: reduceMotionOverride
        )
        let trackShape = RoundedRectangle(cornerRadius: LumeGeometry.controlRadius, style: .continuous)
        ScrollViewReader { scroll in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 2) {
                    ForEach(items) { item in
                        segment(item, palette: palette).id(item)
                    }
                }
                .padding(3)
                .animation(reduceMotion ? nil : .snappy(duration: 0.25), value: current)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { segmentsWidth = $0 }
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { _ in
                scroll.scrollTo(current, anchor: .center)
            }
            .background(palette.segmentedTrack)
            .clipShape(trackShape)
            .overlay(trackShape.strokeBorder(palette.segmentedRule, lineWidth: 1).allowsHitTesting(false))
            .frame(maxWidth: segmentsWidth)
            .frame(maxWidth: .infinity, alignment: .leading)
            .onChange(of: current) { _, item in
                if reduceMotion {
                    scroll.scrollTo(item, anchor: .center)
                } else {
                    withAnimation(.snappy(duration: 0.25)) { scroll.scrollTo(item, anchor: .center) }
                }
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(accessibilityLabelText)
        .accessibilityIdentifier(accessibilityIdentifierText)
        .padding(.horizontal, 16)
    }

    private func segment(_ item: Item, palette: MobileChartV2Palette) -> some View {
        let selected = item == current
        let spoken = spokenTitle?(item) ?? title(item)
        let shape = RoundedRectangle(cornerRadius: LumeGeometry.segmentedItemRadius, style: .continuous)
        return Button {
            onSelect(item)
        } label: {
            Text(title(item))
                .lumeRole(.recordData)
                .fontWeight(selected ? .semibold : .regular)
                .foregroundStyle(selected ? palette.ink : palette.secondary)
                .lineLimit(1)
                .padding(.horizontal, 12)
                .frame(minWidth: LumeGeometry.rowHeight, minHeight: LumeGeometry.rowHeight)
                .background {
                    if selected {
                        shape
                            .fill(palette.segmentedSelected)
                            .overlay(shape.strokeBorder(palette.segmentedRule, lineWidth: 1))
                            .shadow(color: palette.ink.opacity(scheme == .dark ? 0.24 : 0.08), radius: 2, y: 1)
                            .matchedGeometryEffect(id: "selected", in: selectedSegment)
                    }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(spoken)
        .accessibilityShowsLargeContentViewer { Text(spoken) }
        .accessibilityAddTraits(selected ? .isSelected : [])
        .modifier(OptionalAccessibilityIdentifier(identifier: itemIdentifier?(item)))
    }
}

private struct OptionalAccessibilityIdentifier: ViewModifier {
    let identifier: String?

    @ViewBuilder
    func body(content: Content) -> some View {
        if let identifier {
            content.accessibilityIdentifier(identifier)
        } else {
            content
        }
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

    var body: some View {
        MobileChartV2Flow { flags }
    }

    @ViewBuilder
    private var flags: some View {
        let palette = MobileChartV2Palette(scheme: scheme)
        let recorded = allergies.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        if allergiesUnavailable {
            Label("Allergie: dato non disponibile", systemImage: "lock.fill")
                .lumeRole(.recordMeta)
                .foregroundStyle(palette.secondary)
                .accessibilityIdentifier("patient-allergies-unavailable")
        } else if recorded.isEmpty {
            Text("Allergie: nessuna registrata")
                .lumeRole(.recordMeta)
                .foregroundStyle(palette.secondary)
                .accessibilityIdentifier("patient-allergies-empty")
        } else {
            ForEach(recorded, id: \.self) { allergy in
                MobileChartV2Badge(text: "Allergia: \(allergy)", symbol: "exclamationmark.triangle.fill",
                    ink: palette.allergy, fill: palette.allergyFill)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("patient-allergy-pill")
            }
        }
        if isADI {
            MobileChartV2Badge(text: "ADI attiva", ink: palette.care, fill: palette.careFill)
                .accessibilityLabel("Assistenza domiciliare integrata")
                .accessibilityIdentifier("patient-adi-badge")
        }
    }
}
#endif
