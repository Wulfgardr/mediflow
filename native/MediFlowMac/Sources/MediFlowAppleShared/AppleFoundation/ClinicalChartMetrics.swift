import SwiftUI

/// Geometry and text roles shared by every clinical section.
enum ClinicalChartMetrics {
    static let cardRadius = LumeGeometry.planeRadius
    static let cardPadding: CGFloat = 16
    static let innerRadius = LumeGeometry.rowRadius
    static let rowRadius = LumeGeometry.rowRadius
    static let fieldRadius = LumeGeometry.controlRadius
    #if os(macOS)
    static let groupSpacing: CGFloat = 16
    static let sectionSpacing: CGFloat = 20
    static let stackedSectionSpacing: CGFloat = 10
    #else
    static let groupSpacing: CGFloat = 20
    static let sectionSpacing: CGFloat = 20
    static let stackedSectionSpacing: CGFloat = 20
    #endif
    static let itemSpacing: CGFloat = 8
}

extension View {
    func chartGroupHeading() -> some View {
        #if os(macOS)
        font(.caption.weight(.semibold))
            .textCase(.uppercase).tracking(0.6)
            .foregroundStyle(.secondary).accessibilityAddTraits(.isHeader)
        #else
        lumeRole(.recordIsland)
            .foregroundStyle(PlatformColors.ink).accessibilityAddTraits(.isHeader)
        #endif
    }

    func chartRowTitle() -> some View { inkRegister(weight: .semibold) }

    func chartProse() -> some View {
        #if os(macOS)
        inkRegister().lineSpacing(3)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: 540, alignment: .leading)
        #else
        lumeRole(.recordText).lineSpacing(5)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: 640, alignment: .leading)
        #endif
    }

    func chartMetadata() -> some View {
        lumeRole(.recordMeta, mac: .caption).monospacedDigit().foregroundStyle(.recordSecondary)
    }

    @ViewBuilder
    func chartSectionCard() -> some View {
        #if os(macOS)
        frame(maxWidth: .infinity, alignment: .leading)
        #else
        padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .mobileChartIsland()
        #endif
    }
}

struct ChartSectionHeader<Title: View, Controls: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ViewBuilder let title: Title
    @ViewBuilder let controls: Controls

    var body: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: 8) { title; controls }
        } else {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                title
                Spacer(minLength: 8)
                controls
            }
        }
    }
}

struct ChartSectionDivider: View {
    var body: some View {
        #if os(macOS)
        Divider()
        #endif
    }
}

struct ChartGroup<Content: View>: View {
    private let title: String
    private let systemImage: String?
    private let content: Content

    init(_ title: String, systemImage: String? = nil, @ViewBuilder content: () -> Content) {
        self.title = title
        self.systemImage = systemImage
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: ClinicalChartMetrics.itemSpacing) {
            Group {
                if let systemImage { Label(title, systemImage: systemImage) }
                else { Text(title) }
            }
            #if os(macOS)
            .chartGroupHeading()
            #else
            .lumeRole(.recordLabel)
            .foregroundStyle(.recordSecondary)
            .accessibilityAddTraits(.isHeader)
            #endif
            content
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}
