import SwiftUI

extension AppleDeliveryPhase {
    var tintColor: Color {
        switch self {
        case .shipping:
            return PlatformColors.signal(.positive)
        case .foundation:
            return PlatformColors.secondaryInk
        case .next:
            return PlatformColors.signal(.attention)
        case .blocked:
            return PlatformColors.signal(.critical)
        }
    }
}
