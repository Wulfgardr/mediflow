#if os(iOS)
import SwiftUI

struct MobilePatientSectionNavigation: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Binding var selection: PatientWorkspaceSection
    @Binding var showsMeasuresFirst: Bool
    var isWriting = false

    var body: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize || isWriting {
                sectionMenu(compact: true)
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 2) {
                        sectionButton(.overview)
                        sectionButton(.diary)
                        sectionButton(.therapies)
                        sectionButton(.documents)
                        measuresButton
                        sectionButton(.clinical)
                        sectionMenu(compact: false, iconOnly: true)
                    }
                    .fixedSize(horizontal: true, vertical: false)
                    HStack(spacing: 0) {
                        Grid(horizontalSpacing: 0, verticalSpacing: 0) {
                            GridRow {
                                sectionButton(.overview)
                                sectionButton(.diary)
                                sectionButton(.therapies)
                            }
                            GridRow {
                                sectionButton(.documents)
                                measuresButton
                                sectionButton(.clinical)
                            }
                        }
                        sectionMenu(compact: false, iconOnly: true)
                    }
                    .fixedSize(horizontal: true, vertical: false)
                    HStack(spacing: 2) {
                        sectionButton(.overview)
                        sectionButton(.diary)
                        sectionMenu(compact: false)
                    }
                    .fixedSize(horizontal: true, vertical: false)
                    sectionMenu(compact: true)
                }
            }
        }
        .padding(3)
        .background(PlatformColors.groupedBackground, in: RoundedRectangle(cornerRadius: LumeGeometry.controlRadius))
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Sezioni della cartella")
        .accessibilityIdentifier("patient-section-navigation")
    }

    private func select(_ section: PatientWorkspaceSection, measuresFirst: Bool = false) {
        selection = section
        showsMeasuresFirst = measuresFirst
    }

    private func sectionButton(_ section: PatientWorkspaceSection) -> some View {
        let active = section == selection && !(section == .clinical && showsMeasuresFirst)
        return Button { select(section) } label: { segment(title(section), selected: active) }
            .buttonStyle(.plain)
            .accessibilityLabel(section.title)
            .accessibilityAddTraits(active ? .isSelected : [])
            .accessibilityIdentifier("patient-section-\(section.rawValue)")
    }

    private var measuresButton: some View {
        let active = selection == .clinical && showsMeasuresFirst
        return Button { select(.clinical, measuresFirst: true) } label: { segment("Parametri", selected: active) }
            .buttonStyle(.plain)
            .accessibilityAddTraits(active ? .isSelected : [])
            .accessibilityIdentifier("patient-section-measures")
    }

    private func segment(_ text: String, selected: Bool) -> some View {
        Text(text)
            .font(.subheadline.weight(selected ? .semibold : .regular))
            .foregroundStyle(selected ? PlatformColors.ink : PlatformColors.secondaryInk)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(selected ? PlatformColors.chartCardSurface : .clear, in: RoundedRectangle(cornerRadius: LumeGeometry.controlRadius))
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
    }

    private func sectionMenu(compact: Bool, iconOnly: Bool = false) -> some View {
        Menu {
            ForEach([PatientWorkspaceSection.overview, .diary, .therapies, .documents]) { item in
                menuOption(item)
            }
            Button("Parametri", systemImage: "waveform.path.ecg") { select(.clinical, measuresFirst: true) }
            menuOption(.clinical)
            Divider()
            menuOption(.scales)
            menuOption(.prescriptions)
        } label: {
            HStack(spacing: 5) {
                if !iconOnly {
                    Text(compact || ![.overview, .diary].contains(selection) ? selectedTitle : "Sezioni")
                }
                Image(systemName: iconOnly ? "ellipsis" : "chevron.down").font(.caption2.weight(.semibold))
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(PlatformColors.ink)
            .padding(.horizontal, 9)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .accessibilityLabel("Sezione clinica")
        .accessibilityValue(selection == .clinical && showsMeasuresFirst ? "Parametri" : selection.title)
        .accessibilityIdentifier("patient-section-picker")
    }

    private func menuOption(_ item: PatientWorkspaceSection) -> some View {
        Button { select(item) } label: {
            Label(title(item), systemImage: item == selection && !(item == .clinical && showsMeasuresFirst) ? "checkmark" : item.symbolName)
        }
        .accessibilityLabel(item.title)
    }

    private var selectedTitle: String {
        selection == .clinical && showsMeasuresFirst ? "Parametri" : title(selection)
    }

    private func title(_ item: PatientWorkspaceSection) -> String {
        switch item {
        case .overview: "Riepilogo"
        case .diary: "Diario"
        case .clinical: "Controlli"
        default: item.title
        }
    }
}
#endif
