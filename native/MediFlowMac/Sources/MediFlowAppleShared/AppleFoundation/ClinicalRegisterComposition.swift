import SwiftUI

/// Presentation only: form values and write authority stay with the workspace model.
struct ClinicalCreationDisclosure<Content: View>: View {
    let title: String
    let identifier: String
    @ViewBuilder let content: Content

    var body: some View {
        DisclosureGroup {
            content.padding(.vertical, 12)
        } label: {
            Label(title, systemImage: "plus")
                .lumeRole(.recordRow, mac: .body.weight(.medium))
                #if os(macOS)
                .frame(minHeight: 32, alignment: .leading)
                #else
                .frame(minHeight: 44, alignment: .leading)
                #endif
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(identifier)
    }
}

struct ClinicalFormColumns<Leading: View, Trailing: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ViewBuilder let leading: Leading
    @ViewBuilder let trailing: Trailing

    var body: some View {
        if dynamicTypeSize.isAccessibilitySize {
            stackedColumns
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: 24) {
                    leading.frame(maxWidth: .infinity, alignment: .leading)
                    trailing.frame(maxWidth: .infinity, alignment: .leading)
                }.frame(minWidth: 560)
                stackedColumns
            }
        }
    }

    private var stackedColumns: some View {
        VStack(alignment: .leading, spacing: 20) { leading; trailing }
    }
}

#if os(iOS)
private struct ClinicalRowLabelStyle: LabelStyle {
    @ScaledMetric(relativeTo: .body) private var iconWidth = 26

    func makeBody(configuration: Configuration) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            configuration.icon.frame(width: iconWidth)
            configuration.title.frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private struct ClinicalListMargins: ViewModifier {
    func body(content: Content) -> some View {
        GeometryReader { container in
            content
                .contentMargins(.leading, 16 + container.safeAreaInsets.leading, for: .scrollContent)
                .contentMargins(.trailing, 16 + container.safeAreaInsets.trailing, for: .scrollContent)
        }
    }
}
#endif

extension View {
    func clinicalListMargins() -> some View {
        #if os(iOS)
        modifier(ClinicalListMargins())
        #else
        self
        #endif
    }

    func clinicalRowLabel() -> some View {
        #if os(iOS)
        labelStyle(ClinicalRowLabelStyle())
        #else
        self
        #endif
    }
}

struct ClinicalRegisterList<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        #if os(iOS)
        List { Group { content }.listRowBackground(PlatformColors.cardBackground) }
            .listStyle(.insetGrouped)
            .clinicalListMargins()
            .scrollContentBackground(.hidden)
            .background(PlatformColors.groupedBackground)
        #else
        List { content }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(PlatformColors.chartCardSurface)
        #endif
    }
}

struct ClinicalRegisterForm<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        #if os(iOS)
        Form { Group { content }.listRowBackground(PlatformColors.cardBackground) }
            .scrollContentBackground(.hidden)
            .background(PlatformColors.groupedBackground)
        #else
        Form { content }
        #endif
    }
}
