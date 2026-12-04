#if os(iOS)
import SwiftUI

struct MobilePatientSectionNavigation: View {
    @Environment(\.colorScheme) private var scheme
    @Binding var selection: PatientWorkspaceSection
    @Binding var showsMeasuresFirst: Bool
    @Namespace private var selectedPill

    enum Item: String, CaseIterable, Identifiable {
        case overview, diary, therapies, documents, measures, clinical, scales, prescriptions

        var id: String { rawValue }

        var section: PatientWorkspaceSection {
            switch self {
            case .overview: .overview
            case .diary: .diary
            case .therapies: .therapies
            case .documents: .documents
            case .measures, .clinical: .clinical
            case .scales: .scales
            case .prescriptions: .prescriptions
            }
        }

        var title: String {
            switch self {
            case .overview: "Riepilogo"
            case .diary: "Diario"
            case .measures: "Parametri"
            case .clinical: "Controlli"
            case .scales: "Scale"
            default: section.title
            }
        }

        var spokenTitle: String { self == .measures ? title : section.title }

        init(section: PatientWorkspaceSection, showsMeasuresFirst: Bool) {
            switch section {
            case .overview: self = .overview
            case .diary: self = .diary
            case .therapies: self = .therapies
            case .documents: self = .documents
            case .clinical: self = showsMeasuresFirst ? .measures : .clinical
            case .scales: self = .scales
            case .prescriptions: self = .prescriptions
            }
        }
    }

    private var current: Item { Item(section: selection, showsMeasuresFirst: showsMeasuresFirst) }

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(Item.allCases) { item in pill(item).id(item) }
                }
                .padding(.horizontal, 16)
                .animation(.snappy(duration: 0.25), value: current)
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .onAppear { scroll.scrollTo(current, anchor: .center) }
            .onChange(of: current) { _, item in
                withAnimation(.snappy(duration: 0.25)) { scroll.scrollTo(item, anchor: .center) }
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Sezioni della cartella")
        .accessibilityIdentifier("patient-section-navigation")
    }

    private func pill(_ item: Item) -> some View {
        let palette = MobileChartV2Palette(scheme: scheme)
        let selected = item == current
        return Button {
            selection = item.section
            showsMeasuresFirst = item == .measures
        } label: {
            Text(item.title)
                .font(.subheadline.weight(selected ? .semibold : .medium))
                .foregroundStyle(selected ? palette.panel : palette.ink)
                .lineLimit(1)
                .padding(.horizontal, 14)
                .frame(minHeight: 36)
                .background {
                    if selected {
                        Capsule().fill(palette.ink).matchedGeometryEffect(id: "selected", in: selectedPill)
                    } else {
                        Capsule().fill(palette.liftedIsland)
                    }
                }
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(item.spokenTitle)
        .accessibilityShowsLargeContentViewer { Text(item.spokenTitle) }
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("patient-section-\(item.rawValue)")
    }
}
#endif
