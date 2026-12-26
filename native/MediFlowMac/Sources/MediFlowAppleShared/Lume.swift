// LumeKit: opaque clinical surfaces and platform-native transient chrome for
// the universal Apple app.
import Foundation
import SwiftUI

public enum LumeRecordColorRole: String, CaseIterable, Sendable {
    case canvas
    case ink
    case accent
    case warningFill = "warning-fill"
    case criticalFill = "critical-fill"
    case successFill = "success-fill"
    case panel
    case rail
    case tray
    case trayRule = "tray-rule"
    case trayLight = "tray-light"
    case trayShadow = "tray-shadow"
    case island
    case compactIsland = "compact-island"
    case islandRule = "island-rule"
    case change
    case changeRule = "change-rule"
    case proposalRule = "proposal-rule"
}

public enum LumeTone: CaseIterable, Hashable, Sendable {
    case neutral
    case info
    case positive
    case attention
    case critical
}

public enum LumeZone: CaseIterable, Equatable {
    case canvas
    case field
    case focal
    case chrome
}

public struct LumeRegisterPalette: Equatable, Sendable {
    public let canvasHex: String
    public let fieldHex: String
    public let focalHex: String
    public let chromeHex: String
    public let inkPrimaryHex: String
    public let inkMutedHex: String
    public let mineraleHex: String

    public var canvas: Color { Color(lumeHex: canvasHex) }
    public var field: Color { Color(lumeHex: fieldHex) }
    public var focal: Color { Color(lumeHex: focalHex) }
    public var chrome: Color { Color(lumeHex: chromeHex) }
    public var inkPrimary: Color { Color(lumeHex: inkPrimaryHex) }
    public var inkMuted: Color { Color(lumeHex: inkMutedHex) }
    public var minerale: Color { Color(lumeHex: mineraleHex) }

    public var isDark: Bool { inkPrimaryHex != "#14161a" }
    private var isGuardia: Bool { self == LumePalette.guardia }
    public var pencilHex: String { isGuardia ? inkMutedHex : isDark ? "#9aa3b0" : "#5f6878" }
    public var ruleHex: String { isGuardia ? inkMutedHex : isDark ? "#2a2e35" : "#dfe2e7" }
    public var strongRuleHex: String { isGuardia ? inkMutedHex : isDark ? "#3b414b" : "#c9ced6" }
    public var draftRuleHex: String { isGuardia ? inkMutedHex : isDark ? "#2f3a5c" : "#d9e0f3" }
    public var writingHex: String { isGuardia ? focalHex : isDark ? "#1d2333" : "#f3f6fd" }
    public var selectionHex: String { isGuardia ? focalHex : isDark ? "#232a3d" : "#eef2fb" }
    public var hoverHex: String { isGuardia ? focalHex : isDark ? "#20242a" : "#f5f6f8" }
    public var thresholdHex: String { isGuardia ? focalHex : inkPrimaryHex }
    public var thresholdInkHex: String { isGuardia ? inkPrimaryHex : isDark ? "#14161a" : "#ffffff" }
    public var pencil: Color { Color(lumeHex: pencilHex) }
    public var rule: Color { Color(lumeHex: ruleHex) }
    public var strongRule: Color { Color(lumeHex: strongRuleHex) }
    public var draftRule: Color { Color(lumeHex: draftRuleHex) }
    public var writing: Color { Color(lumeHex: writingHex) }
    public var selection: Color { Color(lumeHex: selectionHex) }
    public var hover: Color { Color(lumeHex: hoverHex) }
    public var threshold: Color { Color(lumeHex: thresholdHex) }
    public var thresholdInk: Color { Color(lumeHex: thresholdInkHex) }

    public func surface(for zone: LumeZone) -> Color {
        switch zone {
        case .canvas: canvas
        case .field: field
        case .focal: focal
        case .chrome: chrome
        }
    }
}

public enum LumePalette {
    public static let giorno = LumeRegisterPalette(
        canvasHex: "#e8eaee",
        fieldHex: "#ffffff",
        focalHex: "#ffffff",
        chromeHex: "#e8eaee",
        inkPrimaryHex: "#14161a",
        inkMutedHex: "#555e6b",
        mineraleHex: "#2346b0"
    )

    public static let grafite = LumeRegisterPalette(
        canvasHex: "#101216",
        fieldHex: "#1a1d22",
        focalHex: "#1a1d22",
        chromeHex: "#101216",
        inkPrimaryHex: "#e9ecef",
        inkMutedHex: "#a3acb8",
        mineraleHex: "#9db4ff"
    )

    public static let guardia = LumeRegisterPalette(
        canvasHex: "#0c0e12",
        fieldHex: "#14171d",
        focalHex: "#1a1e26",
        chromeHex: "#090b0e",
        inkPrimaryHex: "#e3e8ee",
        inkMutedHex: "#8792a3",
        mineraleHex: "#7fa0bc"
    )

    public static let warningHex = "#9a6a2f"
    public static let criticalHex = "#a33a2f"
    public static let successHex = "#4b6354"
    public static let plumHex = "#555161"

    public static var warning: Color { PlatformColors.signal(.attention) }
    public static var critical: Color { PlatformColors.signal(.critical) }
    public static var success: Color { PlatformColors.signal(.positive) }
    public static var plum: Color { Color(lumeHex: plumHex) }

    /// Active registers render the exact dossier signal. Guardia remains a
    /// compatibility register with its historical derivation.
    public static func hex(for tone: LumeTone, using palette: LumeRegisterPalette) -> String {
        switch tone {
        case .neutral: return palette.inkMutedHex
        case .info: return palette.mineraleHex
        case .positive: return palette == guardia ? successHex : palette.isDark ? "#8fbf9f" : "#3f5a49"
        case .attention: return palette == guardia ? warningHex : palette.isDark ? "#d9a75f" : "#8a5a1c"
        case .critical: return palette == guardia ? criticalHex : palette.isDark ? "#f08a7d" : criticalHex
        }
    }

    /// The exact sRGB value rendered by `tint(for:using:)`; internal so tests
    /// can fail closed on the derived signal, not only on its DTCG seed.
    static func resolvedHex(for tone: LumeTone, using palette: LumeRegisterPalette) -> String {
        let seed = hex(for: tone, using: palette)
        guard palette == guardia else { return seed }
        switch tone {
        case .neutral, .info:
            return seed
        case .positive, .attention, .critical:
            return mix(seed, with: palette.inkPrimaryHex, seedWeight: 0.6)
        }
    }

    public static func tint(for tone: LumeTone, using palette: LumeRegisterPalette) -> Color {
        Color(lumeHex: resolvedHex(for: tone, using: palette))
    }

    public static func recordHex(for role: LumeRecordColorRole, using palette: LumeRegisterPalette) -> String {
        let register = palette.isDark ? "grafite" : "giorno"
        guard let hex = recordHexValues[register]?[role.rawValue] else {
            preconditionFailure("Missing Lume record color \(register).\(role.rawValue)")
        }
        return hex
    }

    public static func recordColor(_ role: LumeRecordColorRole, using palette: LumeRegisterPalette) -> Color {
        Color(lumeHex: recordHex(for: role, using: palette))
    }

    public static func field(for tone: LumeTone, using palette: LumeRegisterPalette) -> Color {
        let role: String? = switch tone {
        case .attention: "warning-fill"
        case .critical: "critical-fill"
        case .positive: "success-fill"
        case .neutral, .info: nil
        }
        let register = palette.isDark ? "grafite" : "giorno"
        guard let role, let hex = recordHexValues[register]?[role] else { return palette.field }
        return Color(lumeHex: hex)
    }

    /// Retains the historical signal derivation for Guardia alone.
    private static func mix(_ seed: String, with ink: String, seedWeight: Double) -> String {
        guard
            let seedRGB = UInt64(seed.dropFirst(), radix: 16),
            let inkRGB = UInt64(ink.dropFirst(), radix: 16)
        else { preconditionFailure("Invalid Lume signal or ink hex") }
        let inkWeight = 1 - seedWeight
        let channel: (Int) -> Int = { shift in
            let seedByte = Double((seedRGB >> shift) & 0xff)
            let inkByte = Double((inkRGB >> shift) & 0xff)
            let weightedValue = seedByte * seedWeight + inkByte * inkWeight
            return Int(weightedValue.rounded())
        }
        return String(format: "#%02x%02x%02x", channel(16), channel(8), channel(0))
    }

    public static func palette(for colorScheme: ColorScheme, isGuardia: Bool) -> LumeRegisterPalette {
        if colorScheme == .dark, isGuardia {
            return guardia
        }
        return colorScheme == .dark ? grafite : giorno
    }

    static let recordHexValues: [String: [String: String]] = [
        "giorno": [
            "canvas": "#e4e7ec",
            "ink": "#14161a",
            "accent": "#2450b4",
            "warning-fill": "#fbebd9",
            "critical-fill": "#fbe8e6",
            "success-fill": "#e2f1e9",
            "panel": "#ffffff",
            "rail": "#f2f4f7",
            "tray": "#f0f2f4",
            "tray-rule": "#dfe1e5",
            "tray-light": "#ffffff",
            "tray-shadow": "#d9dce1",
            "island": "#ffffff",
            "compact-island": "#f3f4f6",
            "island-rule": "#e7e8eb",
            "change": "#e3ebfa",
            "change-rule": "#bccbe8",
            "proposal-rule": "#2b8098",
        ],
        "grafite": [
            "canvas": "#0d0f12",
            "ink": "#eceef1",
            "accent": "#8cabf7",
            "warning-fill": "#33281e",
            "critical-fill": "#3a2321",
            "success-fill": "#1b2f26",
            "panel": "#17191e",
            "rail": "#16191d",
            "tray": "#101216",
            "tray-rule": "#24262b",
            "tray-light": "#1d1f23",
            "tray-shadow": "#08090b",
            "island": "#1f2228",
            "compact-island": "#1f2228",
            "island-rule": "#2f3238",
            "change": "#1c273d",
            "change-rule": "#364566",
            "proposal-rule": "#4a97ad",
        ],
    ]

    /// Code-first mirror used by the fail-closed JSON parity test.
    public static let tokenHexValues: [String: String] = {
        var tokens = ["signal.warning": warningHex, "signal.critical": criticalHex,
                      "signal.success": successHex, "signal.plum": plumHex]
        for (name, palette) in [("giorno", giorno), ("grafite", grafite), ("guardia", guardia)] {
            let values = [
                "surface.canvas": palette.canvasHex, "surface.field": palette.fieldHex,
                "surface.focal": palette.focalHex, "surface.chrome": palette.chromeHex,
                "surface.draft": palette.writingHex, "surface.selected": palette.selectionHex,
                "surface.hover": palette.hoverHex, "surface.threshold": palette.thresholdHex,
                "ink.primary": palette.inkPrimaryHex, "ink.muted": palette.inkMutedHex,
                "ink.fresh": palette.mineraleHex, "ink.pencil": palette.pencilHex,
                "ink.secondary": palette.inkMutedHex, "ink.threshold": palette.thresholdInkHex,
                "accent.minerale": palette.mineraleHex,
                "rule.default": palette.ruleHex, "rule.strong": palette.strongRuleHex,
                "rule.draft": palette.draftRuleHex,
                "signal.warning": hex(for: .attention, using: palette),
                "signal.critical": hex(for: .critical, using: palette),
                "signal.success": hex(for: .positive, using: palette),
            ]
            for (role, value) in values { tokens["register.\(name).\(role)"] = value }
        }
        for (name, roles) in recordHexValues {
            for (role, value) in roles { tokens["record.\(name).\(role)"] = value }
        }
        return tokens
    }()

}

private extension Color {
    init(lumeHex: String) {
        let value = lumeHex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        guard value.count == 6, let rgb = UInt64(value, radix: 16) else {
            preconditionFailure("Invalid Lume hex color: \(lumeHex)")
        }
        self.init(
            .sRGB,
            red: Double((rgb >> 16) & 0xff) / 255,
            green: Double((rgb >> 8) & 0xff) / 255,
            blue: Double(rgb & 0xff) / 255,
            opacity: 1
        )
    }
}

private struct LumeGuardiaKey: EnvironmentKey {
    static let defaultValue = false
}

public extension EnvironmentValues {
    /// Contextual night refinement. This is not a user-selectable appearance.
    var lumeGuardia: Bool {
        get { self[LumeGuardiaKey.self] }
        set { self[LumeGuardiaKey.self] = newValue }
    }
}

public extension View {
    /// Activates the contextual guardia register inside a dark hierarchy.
    func lumeGuardia(_ isEnabled: Bool = true) -> some View {
        environment(\.lumeGuardia, isEnabled)
    }
}

private struct InkPlaneKey: EnvironmentKey {
    static let defaultValue = false
}

private extension EnvironmentValues {
    var isInsideInkPlane: Bool {
        get { self[InkPlaneKey.self] }
        set { self[InkPlaneKey.self] = newValue }
    }
}

public struct LumeSurface: ViewModifier {
    public let zone: LumeZone
    public let cornerRadius: CGFloat
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.lumeGuardia) private var isGuardia

    public init(zone: LumeZone, cornerRadius: CGFloat = 0) {
        self.zone = zone
        self.cornerRadius = cornerRadius
    }

    public func body(content: Content) -> some View {
        let palette = LumePalette.palette(for: colorScheme, isGuardia: isGuardia)
        content.background(palette.surface(for: zone), in: RoundedRectangle(cornerRadius: cornerRadius))
    }
}

private struct LumeCardStyleModifier: ViewModifier {
    let zone: LumeZone
    let cornerRadius: CGFloat
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.lumeGuardia) private var isGuardia
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.isInsideInkPlane) private var isInsidePlane

    func body(content: Content) -> some View {
        let palette = LumePalette.palette(for: colorScheme, isGuardia: isGuardia)
        content
            .padding(16)
            .background {
                if !isInsidePlane {
                    RoundedRectangle(cornerRadius: cornerRadius).fill(palette.surface(for: zone))
                }
            }
            .overlay(alignment: .top) {
                if isInsidePlane {
                    Rectangle().fill(contrast == .increased ? palette.strongRule : palette.rule).frame(height: 1)
                }
            }
            .environment(\.isInsideInkPlane, true)
    }
}

public struct LumeCard<Content: View>: View {
    private let zone: LumeZone
    private let cornerRadius: CGFloat
    private let content: Content

    public init(zone: LumeZone = .field, cornerRadius: CGFloat = LumeGeometry.planeRadius,
                @ViewBuilder content: () -> Content) {
        self.zone = zone
        self.cornerRadius = cornerRadius
        self.content = content()
    }

    public var body: some View {
        content.modifier(LumeCardStyleModifier(zone: zone, cornerRadius: cornerRadius))
    }
}

/// Scala dei raggi di Punto d'inchiostro (docs/design/punto-inchiostro/01-specifica.md):
/// righe e record 0, controlli, piano e voce in scrittura. Ogni raggio delle viste
/// viene da qui; `AppleRadiusScaleTests` rifiuta un numero scritto a mano.
public enum LumeGeometry {
    public static let rowRadius: CGFloat = 0
    public static let badgeRadius: CGFloat = 8
    public static let segmentedItemRadius: CGFloat = 10
    /// La voce in scrittura ha lo stesso raggio su ogni piattaforma.
    public static let writingRadius: CGFloat = 12
    #if os(macOS)
    public static let controlRadius: CGFloat = 8
    public static let planeRadius: CGFloat = 12
    public static let rowHeight: CGFloat = 40
    #else
    public static let controlRadius: CGFloat = 12
    public static let planeRadius: CGFloat = 18
    public static let rowHeight: CGFloat = 44
    #endif
}

public extension View {
    func lumeSurface(zone: LumeZone, cornerRadius: CGFloat = 0) -> some View {
        modifier(LumeSurface(zone: zone, cornerRadius: cornerRadius))
    }

    func clinicalCardStyle(cornerRadius: CGFloat = LumeGeometry.planeRadius) -> some View {
        modifier(LumeCardStyleModifier(zone: .field, cornerRadius: cornerRadius))
    }

    /// Controls, values, dates and doses use the system face with tabular figures.
    func registro() -> some View { monospacedDigit() }

    /// Only identifiers and classification codes use the bundled monospaced face.
    func codice() -> some View {
        #if os(macOS)
        font(LumeTypography.code)
        #else
        font(LumeTypography.code).monospacedDigit()
        #endif
    }
}

public struct LumePrimaryButtonStyle: ButtonStyle {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isEnabled) private var isEnabled

    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        let palette = LumePalette.palette(for: colorScheme, isGuardia: false)
        #if os(macOS)
        configuration.label
            .font(.body.weight(.semibold))
            .padding(.horizontal, 16)
            .frame(minHeight: LumeGeometry.rowHeight)
            .foregroundStyle(palette.field)
            .background(palette.minerale, in: RoundedRectangle(cornerRadius: LumeGeometry.controlRadius, style: .continuous))
            .opacity(isEnabled ? (configuration.isPressed ? 0.8 : 1) : 0.5)
        #else
        configuration.label
            .lumeRole(.recordRow)
            .padding(.horizontal, 16)
            .frame(minHeight: LumeGeometry.rowHeight)
            .foregroundStyle(palette.thresholdInk)
            .background(
                LumePalette.recordColor(.accent, using: palette),
                in: RoundedRectangle(cornerRadius: LumeGeometry.controlRadius, style: .continuous)
            )
            .opacity(isEnabled ? (configuration.isPressed ? 0.8 : 1) : 0.5)
        #endif
    }
}

public struct LumeSecondaryButtonStyle: ButtonStyle {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isEnabled) private var isEnabled

    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        let palette = LumePalette.palette(for: colorScheme, isGuardia: false)
        let shape = RoundedRectangle(cornerRadius: LumeGeometry.controlRadius, style: .continuous)
        let foreground = configuration.role == .destructive
            ? LumePalette.tint(for: .critical, using: palette)
            : palette.inkPrimary
        configuration.label
            .lumeRole(.recordData)
            .fontWeight(.semibold)
            .padding(.horizontal, 14)
            .frame(minHeight: LumeGeometry.rowHeight)
            .foregroundStyle(foreground)
            .background(palette.field, in: shape)
            .overlay(shape.strokeBorder(palette.strongRule, lineWidth: 1))
            .opacity(isEnabled ? (configuration.isPressed ? 0.8 : 1) : 0.5)
    }
}

struct PatientAllergyPill: View {
    var allergies: [String] = []

    var body: some View {
        ForEach(allergies.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }, id: \.self) { allergy in
            Label(allergy, systemImage: "exclamationmark.triangle.fill")
                .lumeRole(.recordLabel, mac: .footnote.weight(.semibold))
                .foregroundStyle(LumePalette.warning)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(LumePalette.warning.opacity(0.12), in: Capsule())
                .accessibilityLabel("Allergia: \(allergy)")
                .accessibilityIdentifier("patient-allergy-pill")
        }
    }
}

public struct LumeFiloContinuity {
    public let id: AnyHashable
    public let namespace: Namespace.ID
    public let isSource: Bool

    /// Use only for the connector that continues from Quadro to Scheda.
    public init<ID: Hashable>(id: ID, namespace: Namespace.ID, isSource: Bool = true) {
        self.id = AnyHashable(id)
        self.namespace = namespace
        self.isSource = isSource
    }
}

public enum LumeFiloTone {
    case minerale
    case inkMuted
}

private struct FiloPath: Shape {
    let axis: Axis

    func path(in rect: CGRect) -> Path {
        var path = Path()
        switch axis {
        case .horizontal:
            path.move(to: CGPoint(x: rect.minX, y: rect.midY))
            path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
        case .vertical:
            path.move(to: CGPoint(x: rect.midX, y: rect.minY))
            path.addLine(to: CGPoint(x: rect.midX, y: rect.maxY))
        }
        return path
    }
}

public struct Filo: View {
    private let axis: Axis
    private let isConnected: Bool
    private let tone: LumeFiloTone
    private let lineWidth: CGFloat
    private let quadroSchedaContinuity: LumeFiloContinuity?

    @State private var drawProgress: CGFloat = 0
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.lumeGuardia) private var isGuardia
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @Environment(\.appleReduceMotionOverride) private var reduceMotionOverride

    public init(
        axis: Axis = .vertical,
        isConnected: Bool = true,
        tone: LumeFiloTone = .minerale,
        lineWidth: CGFloat = 1.5,
        quadroSchedaContinuity: LumeFiloContinuity? = nil
    ) {
        self.axis = axis
        self.isConnected = isConnected
        self.tone = tone
        self.lineWidth = min(max(lineWidth, 1), 2)
        self.quadroSchedaContinuity = quadroSchedaContinuity
    }

    public var body: some View {
        linkedPath
            .onAppear { updateProgress(isConnected: isConnected) }
            .onChange(of: isConnected) { updateProgress(isConnected: $0) }
    }

    @ViewBuilder
    private var linkedPath: some View {
        if let continuity = quadroSchedaContinuity {
            strokedPath.matchedGeometryEffect(
                id: continuity.id,
                in: continuity.namespace,
                isSource: continuity.isSource
            )
        } else {
            strokedPath
        }
    }

    private var strokedPath: some View {
        let palette = LumePalette.palette(for: colorScheme, isGuardia: isGuardia)
        let color = tone == .minerale ? palette.minerale : palette.inkMuted

        return FiloPath(axis: axis)
            .trim(from: 0, to: drawProgress)
            .stroke(
                color,
                style: StrokeStyle(lineWidth: lineWidth, lineCap: .round, lineJoin: .round)
            )
    }

    private func updateProgress(isConnected: Bool) {
        let target: CGFloat = isConnected ? 1 : 0
        let reduceMotion = AppleAppearanceStore.shouldReduceMotion(
            systemReduceMotion: systemReduceMotion,
            override: reduceMotionOverride
        )
        if reduceMotion {
            var transaction = Transaction()
            transaction.disablesAnimations = true
            withTransaction(transaction) { drawProgress = target }
        } else {
            withAnimation(.easeOut(duration: 0.2)) { drawProgress = target }
        }
    }
}

public struct RigaLista<Content: View>: View {
    private let isSelected: Bool
    private let content: Content

    public init(isSelected: Bool = false, @ViewBuilder content: () -> Content) {
        self.isSelected = isSelected
        self.content = content()
    }

    @Environment(\.colorScheme) private var colorScheme

    public var body: some View {
        let palette = LumePalette.palette(for: colorScheme, isGuardia: false)
        content
            .inkRegister()
            .frame(maxWidth: .infinity, minHeight: LumeGeometry.rowHeight, alignment: .leading)
            #if os(macOS)
            .padding(.horizontal, 12)
            .background(isSelected ? palette.selection : Color.clear)
            #else
            .background {
                if isSelected {
                    RoundedRectangle(cornerRadius: LumeGeometry.badgeRadius, style: .continuous)
                        .fill(palette.selection)
                        .padding(.horizontal, -8)
                }
            }
            #endif
            .contentShape(Rectangle())
    }
}

struct LumeRigaListaModifier: ViewModifier {
    let isSelected: Bool

    func body(content: Content) -> some View {
        RigaLista(isSelected: isSelected) { content }
    }
}

private struct LumeInchiostroModifier: ViewModifier {
    let bozza: Bool
    @Environment(\.colorSchemeContrast) private var contrast

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.lumeGuardia) private var isGuardia
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @Environment(\.appleReduceMotionOverride) private var reduceMotionOverride

    func body(content: Content) -> some View {
        let palette = LumePalette.palette(for: colorScheme, isGuardia: isGuardia)
        let reduceMotion = AppleAppearanceStore.shouldReduceMotion(
            systemReduceMotion: systemReduceMotion,
            override: reduceMotionOverride
        )

        content
            .foregroundStyle(bozza ? (contrast == .increased ? palette.inkMuted : palette.pencil) : palette.inkPrimary)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: bozza)
    }
}

public extension View {
    /// Renders epistemic state through ink. The caller supplies the honest
    /// draft label so wording remains specific to the clinical context.
    func lumeInchiostro(bozza: Bool) -> some View {
        modifier(LumeInchiostroModifier(bozza: bozza))
    }
}

struct LumeGlassModifier<S: Shape>: ViewModifier {
    let shape: S

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.lumeGuardia) private var isGuardia
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @Environment(\.appleReduceMotionOverride) private var reduceMotionOverride
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    func body(content: Content) -> some View {
        let palette = LumePalette.palette(for: colorScheme, isGuardia: isGuardia)
        let reduceMotion = AppleAppearanceStore.shouldReduceMotion(
            systemReduceMotion: systemReduceMotion,
            override: reduceMotionOverride
        )

        if reduceTransparency {
            content.background(palette.chrome, in: shape)
        } else if #available(iOS 26.0, macOS 26.0, *), !reduceMotion {
            content.glassEffect(.regular, in: shape)
        } else {
            content.background(.regularMaterial, in: shape)
        }
    }
}

public extension View {
    /// Liquid Glass belongs to controls, system chrome and transient overlays.
    /// Reduce Transparency always selects an opaque Lume chrome surface.
    func lumeGlass<S: Shape>(in shape: S = Capsule()) -> some View {
        modifier(LumeGlassModifier(shape: shape))
    }
}

#if DEBUG
private struct LumeKitPreview: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("LumeSurface")
                .frame(maxWidth: .infinity, minHeight: 44)
                .lumeSurface(zone: .canvas)

            LumeCard(zone: .field) {
                Text("LumeCard in penombra")
            }

            RigaLista(isSelected: true) {
                HStack {
                    Text("Pressione")
                    Spacer()
                    Text("120/80 mmHg").registro()
                }
            }

            HStack(spacing: 12) {
                Filo(axis: .horizontal)
                    .frame(width: 100, height: 8)
                Text("Provenienza")
                    .lumeInchiostro(bozza: true)
                Text("Bozza").lumeRole(.recordMeta, mac: .caption)
            }
        }
        .padding(24)
        .lumeSurface(zone: .chrome, cornerRadius: LumeGeometry.planeRadius)
        .frame(width: 420)
    }
}

#Preview("LumeKit - giorno") {
    LumeKitPreview()
        .environment(\.colorScheme, .light)
        .lumeGuardia(false)
}

#Preview("LumeKit - grafite") {
    LumeKitPreview()
        .environment(\.colorScheme, .dark)
        .lumeGuardia(false)
}

#Preview("LumeKit - guardia") {
    LumeKitPreview()
        .environment(\.colorScheme, .dark)
        .lumeGuardia()
}
#endif
