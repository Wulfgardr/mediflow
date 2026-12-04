#if os(iOS)
import SwiftUI
import UIKit

struct MobilePatientSpread: Equatable {
    let leadingWidth: CGFloat
    let trailingWidth: CGFloat
    let separation: CGFloat

    static func read(from geometry: GeometryProxy) -> Self? {
        MobilePatientSpreadGeometry.resolve(
            containerSize: geometry.size, leadingInset: geometry.safeAreaInsets.leading,
            trailingInset: geometry.safeAreaInsets.trailing, divisions: divisions(in: geometry),
            isPhone: UIDevice.current.userInterfaceIdiom == .phone
        ).map { Self(leadingWidth: $0.leadingWidth, trailingWidth: $0.trailingWidth, separation: $0.separation) }
    }

    private static func divisions(in geometry: GeometryProxy) -> [MobilePatientSpreadGeometry.Division] {
        #if DEBUG
        if ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_UNREPORTED_FOLD"] == "1" { return [] }
        #endif
        #if compiler(>=6.4.2)
        if #available(iOS 27.1, *) {
            return geometry.reservedRegions(kind: .division, options: .includeInactive)
                .map { MobilePatientSpreadGeometry.Division(frame: $0.frame) }
        }
        #endif
        return []
    }

    func regions<Leading: View, Trailing: View>(
        @ViewBuilder leading: () -> Leading,
        @ViewBuilder trailing: () -> Trailing
    ) -> some View {
        HStack(alignment: .top, spacing: separation) {
            leading()
                .frame(width: leadingWidth)
                .clipped()
                .contentShape(Rectangle())
            trailing()
                .frame(width: trailingWidth)
                .clipped()
                .contentShape(Rectangle())
        }
    }
}

private struct MobileClinicalIsland: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.lumeGuardia) private var isGuardia

    func body(content: Content) -> some View {
        let palette = LumePalette.palette(for: colorScheme, isGuardia: isGuardia)
        let shape = RoundedRectangle(cornerRadius: LumeGeometry.planeRadius, style: .continuous)
        content.lumeSurface(zone: .field, cornerRadius: LumeGeometry.planeRadius)
            .overlay {
                shape.strokeBorder(contrast == .increased ? palette.strongRule : palette.rule, lineWidth: 1)
                    .allowsHitTesting(false)
            }
    }
}

extension ToolbarContent {
    @ToolbarContentBuilder
    func patientBarItem() -> some ToolbarContent {
        if #available(iOS 26.0, *) {
            sharedBackgroundVisibility(.hidden)
        } else {
            self
        }
    }
}

extension View {
    func patientBar() -> some View {
        navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(PlatformColors.groupedBackground, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
    }

    func mobileClinicalIsland() -> some View {
        modifier(MobileClinicalIsland())
    }
}
#endif
