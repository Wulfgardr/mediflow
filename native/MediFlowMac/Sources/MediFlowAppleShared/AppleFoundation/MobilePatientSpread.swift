#if os(iOS)
import SwiftUI

struct MobilePatientSpread: Equatable {
    let leadingWidth: CGFloat
    let trailingWidth: CGFloat
    let separation: CGFloat

    static func read(from geometry: GeometryProxy) -> Self? {
        #if compiler(>=6.4.2)
        if #available(iOS 27.1, *) {
            let width = geometry.size.width
            guard let division = geometry.reservedRegions(kind: .division, options: .includeInactive)
                .first(where: { !$0.isActive && $0.frame.height > $0.frame.width }) else { return nil }
            let leading = division.frame.minX
            let trailing = width - division.frame.maxX
            guard min(leading, trailing) >= PatientsWorkspaceLayout.minimumListWidth else { return nil }
            return Self(leadingWidth: leading, trailingWidth: trailing, separation: division.frame.width)
        }
        #endif
        return nil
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

    var isGlass: Bool

    func body(content: Content) -> some View {
        let palette = LumePalette.palette(for: colorScheme, isGuardia: isGuardia)
        let shape = RoundedRectangle(cornerRadius: LumeGeometry.planeRadius, style: .continuous)
        Group {
            if isGlass && contrast != .increased {
                content.lumeGlass(in: shape)
            } else {
                content.lumeSurface(zone: .field, cornerRadius: LumeGeometry.planeRadius)
            }
        }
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

    func mobileClinicalIsland(glass: Bool = false) -> some View {
        modifier(MobileClinicalIsland(isGlass: glass))
    }
}
#endif
