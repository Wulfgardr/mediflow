#if os(iOS)
import SwiftUI
import UIKit
import XCTest
@testable import MediFlowAppleShared

final class MobileChartV2PaletteTests: XCTestCase {
    private let schemes: [(ColorScheme, LumeRegisterPalette)] = [(.light, LumePalette.giorno), (.dark, LumePalette.grafite)]

    func testChartSurfacesAndInksComeFromTheLumeRegister() {
        for (scheme, register) in schemes {
            let palette = MobileChartV2Palette(scheme: scheme)
            XCTAssertEqual(palette.register, register)
            XCTAssertEqual(hex(palette.canvas), register.canvasHex)
            XCTAssertEqual(hex(palette.panel), register.fieldHex)
            XCTAssertEqual(hex(palette.liftedIsland), register.fieldHex)
            XCTAssertEqual(hex(palette.ink), register.inkPrimaryHex)
            XCTAssertEqual(hex(palette.secondary), register.inkMutedHex)
            XCTAssertEqual(hex(palette.accent), LumePalette.recordHex(for: .accent, using: register))
            XCTAssertEqual(hex(palette.changed), LumePalette.recordHex(for: .change, using: register))
            XCTAssertEqual(hex(palette.changedLine), LumePalette.recordHex(for: .changeRule, using: register))
            XCTAssertEqual(hex(palette.allergy), LumePalette.resolvedHex(for: .critical, using: register))
            XCTAssertEqual(hex(palette.allergyFill), LumePalette.recordHex(for: .criticalFill, using: register))
            XCTAssertEqual(hex(palette.care), LumePalette.resolvedHex(for: .positive, using: register))
            XCTAssertEqual(hex(palette.careFill), LumePalette.recordHex(for: .successFill, using: register))
            XCTAssertEqual(hex(palette.warning), LumePalette.resolvedHex(for: .attention, using: register))
            XCTAssertEqual(hex(palette.warningFill), LumePalette.recordHex(for: .warningFill, using: register))
            XCTAssertEqual(hex(palette.draft), register.pencilHex)
            XCTAssertEqual(hex(palette.line), register.ruleHex)
            XCTAssertEqual(hex(palette.border), register.strongRuleHex)
        }
        XCTAssertEqual(MobileChartV2Radius.island, LumeGeometry.planeRadius)
        XCTAssertEqual(MobileChartV2Radius.row, LumeGeometry.controlRadius)
    }

    func testSecondaryDraftAndAccentInksStayReadableOnEveryChartSurface() {
        for (scheme, _) in schemes {
            let palette = MobileChartV2Palette(scheme: scheme)
            for (surfaceName, surface) in [("canvas", palette.canvas), ("island", palette.liftedIsland), ("changed", palette.changed)] {
                for (inkName, ink) in [("secondary", palette.secondary), ("draft", palette.draft), ("accent", palette.accent)] {
                    let ratio = contrast(ink, surface)
                    XCTAssertGreaterThanOrEqual(ratio, 4.5, "\(inkName) on \(surfaceName) in \(scheme): \(ratio)")
                }
            }
            XCTAssertGreaterThanOrEqual(contrast(palette.allergy, palette.allergyFill), 4.5)
            XCTAssertGreaterThanOrEqual(contrast(palette.care, palette.careFill), 4.5)
            XCTAssertGreaterThanOrEqual(contrast(palette.warning, palette.warningFill), 4.5)
            XCTAssertGreaterThanOrEqual(contrast(palette.onAccent, palette.accent), 4.5)
            XCTAssertGreaterThan(contrast(palette.border, palette.panel), contrast(palette.line, palette.panel))
        }
    }

    private func components(_ color: Color) -> (Double, Double, Double) {
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
        XCTAssertTrue(UIColor(color).getRed(&red, green: &green, blue: &blue, alpha: &alpha))
        return (Double(red), Double(green), Double(blue))
    }

    private func hex(_ color: Color) -> String {
        let (red, green, blue) = components(color)
        return String(format: "#%02x%02x%02x", Int((red * 255).rounded()), Int((green * 255).rounded()), Int((blue * 255).rounded()))
    }

    private func contrast(_ foreground: Color, _ background: Color) -> Double {
        func luminance(_ color: Color) -> Double {
            let (red, green, blue) = components(color)
            func linear(_ value: Double) -> Double {
                value <= 0.03928 ? value / 12.92 : pow((value + 0.055) / 1.055, 2.4)
            }
            return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
        }
        let first = luminance(foreground)
        let second = luminance(background)
        return (max(first, second) + 0.05) / (min(first, second) + 0.05)
    }
}
#endif
