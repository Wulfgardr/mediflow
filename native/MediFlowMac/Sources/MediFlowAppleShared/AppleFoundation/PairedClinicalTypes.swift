import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// ADR 0071 Fase 1: the Vetro Clinico presentation for the clinical status enums.
// The domain enums (PairedDiaryEntryType/PairedTherapyStatus/PairedCheckupStatus)
// live in MediFlowCore; their tone (a presentation concern, VetroTone) stays here
// in the Apple UI layer.

extension PairedTherapyStatus {
    /// Vetro Clinico status tone for a therapy.
    var tone: VetroTone {
        switch self {
        case .active:
            return .positive
        case .unverified, .suspended:
            return .attention
        case .completed:
            return .neutral
        }
    }
}

extension PairedCheckupStatus {
    /// Vetro Clinico status tone for a checkup.
    var tone: VetroTone {
        switch self {
        case .pending:
            return .info
        case .completed:
            return .positive
        case .cancelled:
            return .neutral
        }
    }
}

/* @Codex */
enum PairedServicePrescriptionStatus: String, CaseIterable, Identifiable {
    case prescribed
    case booked
    case performed
    case reportReceived = "report_received"
    case cancelled

    var id: String { rawValue }

    var title: String {
        switch self {
        case .prescribed: "Prescritta"
        case .booked: "Prenotata"
        case .performed: "Eseguita"
        case .reportReceived: "Referto ricevuto"
        case .cancelled: "Annullata"
        }
    }

    var tone: VetroTone {
        switch self {
        case .prescribed: .info
        case .booked: .attention
        case .performed: .positive
        case .reportReceived: .positive
        case .cancelled: .neutral
        }
    }

    static func title(for rawValue: String) -> String {
        PairedServicePrescriptionStatus(rawValue: rawValue)?.title ?? rawValue
    }

    static func tone(for rawValue: String) -> VetroTone {
        PairedServicePrescriptionStatus(rawValue: rawValue)?.tone ?? .neutral
    }
}

/* @Codex */
enum PairedServicePrescriptionCategory: String, CaseIterable, Identifiable {
    case lab
    case imaging
    case visit
    case rehab
    case screening
    case procedure
    case other

    var id: String { rawValue }

    var title: String {
        switch self {
        case .lab: "Laboratorio"
        case .imaging: "Imaging"
        case .visit: "Visita"
        case .rehab: "Riabilitazione"
        case .screening: "Screening"
        case .procedure: "Procedura"
        case .other: "Altro"
        }
    }
}

/* @Codex */
enum PairedServicePrescriptionPriority: String, CaseIterable, Identifiable {
    case routine
    case p = "P"
    case d = "D"
    case b = "B"
    case u = "U"
    case unknown

    var id: String { rawValue }

    var title: String {
        switch self {
        case .routine: "Routine"
        case .p: "Programmata (P)"
        case .d: "Differibile (D)"
        case .b: "Breve (B)"
        case .u: "Urgente (U)"
        case .unknown: "Non indicata"
        }
    }
}

/* @Codex */
enum PairedPrescriptionSource: String, CaseIterable, Identifiable {
    case manual
    case documentReview = "document_review"

    var id: String { rawValue }

    var title: String {
        switch self {
        case .manual: "Manuale"
        case .documentReview: "Da documento revisionato"
        }
    }
}

/* @Codex */
// S6 (D15): the two single-record FSE profiles validateFseDocument already
// supports (lib/fse-validation.ts PROFILE_THERAPY_MEDICATION /
// PROFILE_OBSERVATION_VITALS). Raw values are the exact wire profile strings.
enum PairedFseDocumentValidationProfile: String, CaseIterable, Identifiable {
    case therapyMedication = "therapy-medication-v1"
    case observationVitals = "observation-vitals-v1"

    var id: String { rawValue }

    var title: String {
        switch self {
        case .therapyMedication: "Terapia"
        case .observationVitals: "Osservazione"
        }
    }
}

/* @Codex */
enum PairedProstheticPrescriptionStatus: String, CaseIterable, Identifiable {
    case draft
    case prescribed
    case submitted
    case authorized
    case delivered
    case tested
    case cancelled

    var id: String { rawValue }

    var title: String {
        switch self {
        case .draft: "Bozza"
        case .prescribed: "Prescritta"
        case .submitted: "Inviata"
        case .authorized: "Autorizzata"
        case .delivered: "Consegnata"
        case .tested: "Collaudata"
        case .cancelled: "Annullata"
        }
    }

    var tone: VetroTone {
        switch self {
        case .draft: .neutral
        case .prescribed: .info
        case .submitted: .attention
        case .authorized: .positive
        case .delivered: .positive
        case .tested: .positive
        case .cancelled: .neutral
        }
    }

    /// Stati raggiungibili da questo, escluso sé stesso (WUL-800): avanti anche
    /// saltando passi ma collaudo solo da prescritta in poi, annullabile tranne da
    /// collaudata, indietro di un passo. Il server applica la stessa tabella; i test
    /// la confrontano con docs/domain/clinical-status-transitions.json.
    var allowedTargets: [PairedProstheticPrescriptionStatus] {
        switch self {
        case .draft: [.prescribed, .submitted, .authorized, .delivered, .cancelled]
        case .prescribed: [.submitted, .authorized, .delivered, .tested, .cancelled, .draft]
        case .submitted: [.authorized, .delivered, .tested, .cancelled, .prescribed]
        case .authorized: [.delivered, .tested, .cancelled, .submitted]
        case .delivered: [.tested, .cancelled, .authorized]
        case .tested: [.delivered]
        case .cancelled: [.draft, .prescribed]
        }
    }

    static func title(for rawValue: String) -> String {
        PairedProstheticPrescriptionStatus(rawValue: rawValue)?.title ?? rawValue
    }

    static func tone(for rawValue: String) -> VetroTone {
        PairedProstheticPrescriptionStatus(rawValue: rawValue)?.tone ?? .neutral
    }
}

/* @Codex */
enum PairedProstheticPrescriptionCategory: String, CaseIterable, Identifiable {
    case standard
    case oxygen
    case repair
    case replacement
    case trial
    case other

    var id: String { rawValue }

    var title: String {
        switch self {
        case .standard: "Ausilio standard"
        case .oxygen: "Ossigenoterapia"
        case .repair: "Riparazione"
        case .replacement: "Sostituzione"
        case .trial: "Prova/valutazione"
        case .other: "Altro"
        }
    }
}

/* @Codex */
struct ClinicalSignalCount: Equatable, Sendable {
    let count: Int
    let atCap: Bool

    var displayText: String {
        atCap ? "\(count)+" : "\(count)"
    }

    static func exact(_ count: Int) -> ClinicalSignalCount {
        ClinicalSignalCount(count: max(0, count), atCap: false)
    }

    static func fromLoadedList(
        count: Int,
        loadedCount: Int,
        limit: Int = HomeBaseClinicalListLimit.boundaryMaximum
    ) -> ClinicalSignalCount {
        ClinicalSignalCount(count: max(0, count), atCap: loadedCount >= max(1, limit))
    }
}

enum PairedPatientsConnectionState: Equatable {
    case notLoaded
    case cached
    case pairedOnline
    case pairedOfflineDegraded
    case sessionExpired

    var title: String {
        switch self {
        case .notLoaded:
            return "Non caricato"
        case .cached:
            return "Cache locale"
        case .pairedOnline:
            return "Paired online"
        case .pairedOfflineDegraded:
            return "Offline degradato"
        case .sessionExpired:
            return "Sessione scaduta"
        }
    }

    var symbolName: String {
        switch self {
        case .notLoaded:
            return "circle"
        case .cached:
            return "clock.arrow.circlepath"
        case .pairedOnline:
            return "checkmark.circle.fill"
        case .pairedOfflineDegraded:
            return "exclamationmark.triangle.fill"
        case .sessionExpired:
            return "person.crop.circle.badge.exclamationmark"
        }
    }

    var tintColor: Color {
        switch self {
        case .notLoaded:
            return .secondary
        case .cached:
            return .secondary
        case .pairedOnline:
            return PlatformColors.signal(.positive)
        case .pairedOfflineDegraded:
            return PlatformColors.signal(.attention)
        case .sessionExpired:
            return PlatformColors.signal(.attention)
        }
    }
}
