import SwiftUI
import Combine
import CryptoKit
import MediFlowCore  // CryptoService now lives in the platform-free core (ADR 0071)
#if os(macOS)
import AppKit
#else
import UIKit
#endif

@MainActor
final class PairedPatientsWorkspaceModel: ObservableObject, ClinicalNavigationWorkspace {
    /// The operator field-crypto master key, derived from the PIN at login and
    /// held only in memory (never @Published, never persisted in clear). nil until
    /// a successful login delivers and unwraps it.
    private var masterKey: SymmetricKey? { didSet { if masterKey == nil { ReadProofLedger.clear() } } }
    /// Identity of the operator from the last successful login, kept in memory
    /// only so the settings profile section can prefill and target
    /// PUT /api/auth/profile. Cleared wherever session and master key are cleared.
    struct OperatorIdentity: Equatable {
        let userId: String
        let displayName: String?
        let ambulatoryName: String?
    }
    @Published private(set) var operatorIdentity: OperatorIdentity? {
        didSet { if oldValue?.userId != operatorIdentity?.userId { invalidateMobileVisitAuthority(); discardCachedPatientPresentation() } }
    }
    private(set) lazy var settingsProfileModel = SettingsProfileModel(
        connectionProvider: { [weak self] in self?.nativeOperatorConnection },
        profileUpdated: { [weak self] profile, authority in self?.noteProfileUpdated(profile, connection: authority) },
        sessionExpired: { [weak self] in await self?.lockSessionNow() }
    )

    private var nativeFabricPresentations: [NativeOrdinaryFunction: NativeFabricPresentationOwner] = [:]

    func nativeFabricPresentation(for function: NativeOrdinaryFunction) -> NativeFabricPresentationOwner {
        if let owner = nativeFabricPresentations[function] { return owner }
        let owner = NativeFabricPresentationOwner(workspace: self, function: function)
        nativeFabricPresentations[function] = owner
        return owner
    }

    @Published var serverURL = HomeBasePairedSettings.defaultServerURL {
        didSet { invalidateLoginIfChanged(oldValue, serverURL) }
    }
    @Published var tlsPin = "" {
        didSet { invalidateLoginIfChanged(oldValue, tlsPin) }
    }
    @Published var pairedClientId = "" {
        didSet { invalidateLoginIfChanged(oldValue, pairedClientId) }
    }
    @Published var pairedClientToken = "" {
        didSet { invalidateLoginIfChanged(oldValue, pairedClientToken) }
    }
    @Published var username = ""
    @Published var password = ""
    @Published var ambulatoryId = "" {
        didSet {
            guard oldValue.trimmedOrNil != ambulatoryId.trimmedOrNil else { return }
            mobileVisit?.lock()
            discardCachedPatientPresentation()
            invalidatePatientLoadContext()
            patients = []
            clearSelectedPatientWorkspace()
        }
    }
    @Published private(set) var patientCSVImport: PatientCSVImportModel?
    @Published private(set) var availableAmbulatories: [NetworkAmbulatorySummary] = []
    @Published private(set) var patients: [HomeBasePatientSummary] = []
    @Published private(set) var selectedPatientID: String?
    // Per-workspace presentation state, never persisted or sent to the API.
    @Published var activePatientSection: PatientWorkspaceSection = .overview
    @Published private(set) var selectedPatient: HomeBasePatientDetail? {
        didSet {
            let previousID = oldValue?.id
            let currentID = selectedPatient?.id
            if let currentID {
                selectedPatientID = currentID
            } else if selectedPatientID == previousID {
                selectedPatientID = nil
            }
            restoreObservationSends()
            guard previousID != currentID else { return }
            if chartExit != nil { chartExit = nil }
            patientCSVImport?.invalidate()
            cancelEditingPatient()
            editablePatientFields = [:]
            lockedPatientFields = []
            invalidateAttachmentPatientState()
            invalidatePatientBoundNewEntryState()
        }
    }
    @Published private(set) var entries: [HomeBaseEntrySummary] = []
    /// The patient whose diary `entries` was read for. `nil` means the list has
    /// not been read, which the diary must not present as an empty diary.
    @Published private(set) var entriesPatientId: String?
    var selectedPatientEntriesRead: Bool {
        guard let id = selectedPatient?.id else { return false }
        return entriesPatientId == id
    }
    @Published private(set) var therapies: [HomeBaseTherapySummary] = []
    @Published private(set) var checkups: [HomeBaseCheckupSummary] = []
    @Published private(set) var observations: [HomeBaseObservationSummary] = []
    @Published private(set) var patientReportURL: URL?
    @Published private(set) var servicePrescriptions: [HomeBaseServicePrescriptionSummary] = []
    @Published private(set) var servicePrescriptionItems: [HomeBaseServicePrescriptionItemSummary] = []
    @Published private(set) var prostheticPrescriptions: [HomeBaseProstheticPrescriptionSummary] = []
    @Published private(set) var patientFHIRExportURL: URL?
    @Published private(set) var pendingFHIRWarningValidation: HomeBaseValidatePatientExportResponse?
    @Published var isDiaryComposerOpen = false
    var hasNewEntryDraft: Bool {
        !newEntryTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || newEntryType != .note || !newEntryEditorDocument.isEffectivelyEmpty
            || !newEntryAttachmentIds.isEmpty
            || !newEntryVisitTranscript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || newEntryVisitDraftResponse != nil
    }
    @Published var newEntryTitle = ""
    @Published var newEntryType: PairedDiaryEntryType = .note
    // S7 (Wave 5, D10/D11): the editor's typed model, never a raw string. The
    // content sealed on save is always ClinicalRichText.render(document:) of
    // this model (see createEntryForSelectedPatient/updateEditingEntry) so no
    // save path can bypass the transcoder. The 2000-char limit is gone (web
    // parity, D11); canCreateEntry/canUpdateEditingEntry gate on emptiness only.
    @Published var newEntryEditorDocument = ClinicalRichTextEditorDocument()
    // S7 (D4, ADR 0076 Classe B): ids of already-uploaded patient attachments to
    // reference from this entry. Validated against model.attachments via
    // HomeBaseAttachmentReferenceValidator immediately before sealing.
    @Published var newEntryAttachmentIds: Set<String> = []
    // S7 (D5, ADR 0076 Classe E): transcript -> compute visit-draft-only,
    // never auto-saved. See computeVisitDraftForNewEntry.
    @Published var newEntryVisitTranscript = "" {
        didSet {
            guard !oldValue.utf8.elementsEqual(newEntryVisitTranscript.utf8) else { return }
            if showingVisitDraftRefusal { errorMessage = nil }
            newEntryVisitTranscriptMutationReference = UUID()
            discardVisitDraft()
        }
    }
    @Published private(set) var newEntryVisitDraftResponse: HomeBaseVisitDraftResponse?
    // Mandatory review gate (ADR 0073 form_prefill_only): flips back to false
    // every time a NEW draft is computed, so a stale review never authorizes a
    // later, different draft.
    @Published var newEntryVisitDraftReviewed = false
    // defense in depth for the review/insert gate. A response can only
    // authorize insertion while the same patient remains selected.
    private var newEntryVisitDraftPatientId: String?
    // a draft is usable only for the exact transcript mutation that
    // produced it. The UUID prevents A -> B -> A from reviving an in-flight or
    // previously reviewed draft; the digest binds the exact UTF-8 payload.
    private var newEntryVisitTranscriptMutationReference = UUID()
    private var newEntryVisitDraftMutationReference: UUID?
    private var newEntryVisitDraftTranscriptDigest: Data?
    @Published private(set) var editingEntryId: String?
    @Published private(set) var editingEntryVersion: Int?
    @Published private(set) var editingEntryLockedFields: LockedClinicalFields = []
    // A conflict/reloaded version never silently rebases the local draft.
    @Published private(set) var editingEntryRequiresReconciliation = false
    @Published private(set) var editingEntryRemoteReview: HomeBaseEntrySummary?
    private var editingEntryDraftID = UUID()
    @Published var editEntryTitle = ""
    @Published var editEntryType: PairedDiaryEntryType?
    @Published var editEntryEditorDocument = ClinicalRichTextEditorDocument()
    @Published var editEntryAttachmentIds: Set<String> = []
    private var editingEntryOriginalContent: String?
    // Lets updateEditingEntry() reseal attachment references ONLY when the
    // operator actually changed the selection: model.attachments may still be
    // empty this session (Documenti section never opened, or the capability
    // isn't granted), which would otherwise make every edit of an entry that
    // already references attachments fail re-validation for no reason.
    private var editingEntryOriginalAttachmentIds: Set<String>?
    @Published var editPatientFirstName = ""
    @Published var editPatientLastName = ""
    @Published var editPatientTaxCode = ""
    @Published var editPatientIdentifierType = "cf"
    @Published var editPatientHasEstimatedBirthYear = false
    @Published var editPatientBirthYear = ""
    /* the wire day is Gregorian UTC, matching the web date-only editor. */
    @Published var editPatientBirthDate: Date? { didSet { editPatientBirthDateChosen = true } }
    /* The picker opens on today: a date counts only once someone picked it or it came from the record. */
    @Published private(set) var editPatientBirthDateChosen = true
    private var editingPatientBaseline: (id: String, version: Int, birthDate: Date?, identifierType: String, taxCode: String, birthDatePrecision: String, birthYear: Int?)?
    private var patientEditGeneration = UUID()
    static var patientBirthDateCalendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        return calendar
    }
    @Published var editPatientAddress = ""
    @Published var editPatientPhone = ""
    @Published var editPatientCaregiver = ""
    @Published var editPatientNotes = ""
    @Published var editPatientIsArchived = false
    /* one archive draft/policy for the profile editor and archive sheet. */
    enum PatientArchiveReason: String, CaseIterable {
        case assignedMMG = "assigned_mmg", deceased, other
        var label: String {
            switch self {
            case .assignedMMG: return "Assegnato a MMG"
            case .deceased: return "Decesso"
            case .other: return "Altro"
            }
        }
    }
    @Published var editPatientArchiveReason = ""
    @Published var editPatientArchiveNote = ""
    @Published private(set) var isEditingPatientArchive = false
    private var patientArchiveGeneration = UUID()
    private struct PatientArchiveBaseline {
        let id: String
        let version: Int
        let isArchived: Bool
        let reason: PatientFieldCrypto.EditableField
        let note: PatientFieldCrypto.EditableField
    }
    private var patientArchiveBaseline: PatientArchiveBaseline?
    @Published private(set) var editPatientDiagnoses: [ClinicalDiagnosis] = []
    @Published var editPatientIsAdi = false
    @Published private(set) var editPatientExemptions: [String] = []
    enum EncryptedPatientField: Hashable {
        case address, phone, caregiver, notes, diagnoses, exemptions, archiveReason, archiveNote, allergies
    }
    @Published private(set) var lockedPatientFields: Set<EncryptedPatientField> = []
    private var editablePatientFields: [EncryptedPatientField: PatientFieldCrypto.EditableField] = [:]
    @Published var newExemptionCode = ""
    @Published private(set) var exemptionCatalogResults: [HomeBaseExemptionSummary] = []
    @Published private(set) var isSearchingExemptionCatalog = false
    @Published private(set) var exemptionCatalogStatusMessage: String?
    @Published var isCreatingPatient = false
    @Published var newPatientFirstName = ""
    @Published var newPatientLastName = ""
    @Published var newPatientTaxCode = ""
    @Published var newPatientIdentifierType = "cf"
    @Published var newPatientHasEstimatedBirthYear = false
    @Published var newPatientBirthYear = ""
    @Published var newPatientHasBirthDate = false
    @Published var newPatientBirthDate = Date() { didSet { newPatientBirthDateChosen = true } }
    @Published private(set) var newPatientBirthDateChosen = false
    @Published var newPatientAddress = ""
    @Published var newPatientPhone = ""
    @Published var newPatientCaregiver = ""
    @Published var newDiagnosisCode = ""
    @Published var newDiagnosisDescription = ""
    @Published private(set) var isEditingPatient = false
    @Published var newTherapyDrugName = ""
    @Published var newTherapyAIC = ""
    @Published var newTherapyATC = ""
    @Published var newTherapyActivePrinciple = ""
    @Published var newTherapyDosage = ""
    @Published var newTherapyMotivation = ""
    @Published var newTherapyStatus: PairedTherapyStatus = .active
    @Published var newTherapyStartDate = Date()
    @Published var newTherapyHasEndDate = false
    @Published var newTherapyEndDate = Date()
    @Published var newTherapyDiagnosisCode = ""
    @Published private(set) var newTherapyDrugCatalogResults: [HomeBaseDrugSummary] = []
    @Published private(set) var isSearchingNewTherapyDrugCatalog = false
    @Published private(set) var editingTherapyId: String?
    @Published private(set) var editingTherapyVersion: Int?
    @Published var editTherapyDrugName = ""
    @Published var editTherapyAIC = ""
    @Published var editTherapyATC = ""
    @Published var editTherapyActivePrinciple = ""
    @Published var editTherapyDosage = ""
    @Published var editTherapyMotivation = ""
    @Published private(set) var editingTherapyLockedFields: LockedClinicalFields = []
    @Published var editTherapyStatus: PairedTherapyStatus = .active {
        didSet {
            guard editTherapyStatus != oldValue else { return }
            // WUL-800: riattivando una terapia conclusa la data di conclusione non resta come fine programmata.
            if editTherapyStatus == .active, editTherapySavedStatus == .completed {
                editTherapyHasEndDate = false
            }
            // Tornando a «Conclusa» ritorna la data salvata; concludendo prima di una fine programmata vale oggi.
            if editTherapyStatus == .completed {
                if editTherapySavedStatus == .completed, let saved = editTherapySavedEndDate {
                    editTherapyHasEndDate = true
                    editTherapyEndDate = saved
                } else if editTherapyHasEndDate, editTherapyEndDate > Date() {
                    editTherapyEndDate = Date()
                }
            }
        }
    }
    /// Data di fine salvata della terapia in modifica, per tornare a «Conclusa» senza perderla.
    var editTherapySavedEndDate: Date?
    /// Stato salvato della terapia in modifica: limita le scelte ai passaggi ammessi.
    @Published var editTherapySavedStatus: PairedTherapyStatus?
    private(set) var editTherapySavedDiagnosisCode: String?
    private(set) var editTherapySavedDiagnosisName: String?
    var editTherapyStatusOptions: [PairedTherapyStatus] {
        editTherapySavedStatus?.allowedTargets ?? PairedTherapyStatus.allCases
    }
    @Published var editTherapyHasStart = true
    @Published var editTherapyStartDate = Date()
    @Published var editTherapyHasEndDate = false
    @Published var editTherapyEndDate = Date()
    @Published var editTherapyDiagnosisCode = ""
    @Published private(set) var editTherapyDrugCatalogResults: [HomeBaseDrugSummary] = []
    @Published private(set) var isSearchingEditTherapyDrugCatalog = false
    @Published private(set) var drugCatalogStatusMessage: String?
    @Published var newCheckupTitle = ""
    @Published var newCheckupNotes = ""
    @Published var newCheckupStatus: PairedCheckupStatus = .pending
    @Published var newCheckupDate = Date()
    @Published private(set) var editingCheckupId: String?
    @Published private(set) var editingCheckupVersion: Int?
    @Published var editCheckupTitle = ""
    @Published var editCheckupNotes = ""
    @Published private(set) var editingCheckupLockedFields: LockedClinicalFields = []
    @Published var editCheckupStatus: PairedCheckupStatus = .pending
    /// Stato salvato del controllo in modifica: limita le scelte ai passaggi ammessi.
    @Published var editCheckupSavedStatus: PairedCheckupStatus?
    var editCheckupStatusOptions: [PairedCheckupStatus] {
        editCheckupSavedStatus?.allowedTargets ?? PairedCheckupStatus.allCases
    }
    @Published var editCheckupDate = Date()
    @Published var newObservationDisplay = ""
    @Published var newObservationCode = ""
    @Published var newObservationValue = ""
    @Published var newObservationUnitCode = ""
    @Published var newObservationNotes = ""
    @Published var newObservationObservedAt = Date()
    @Published private(set) var newObservationCodeTerminologyResults: [HomeBaseTerminologyItem] = []
    @Published private(set) var newObservationUnitTerminologyResults: [HomeBaseTerminologyItem] = []
    @Published private(set) var isSearchingNewObservationCodeTerminology = false
    @Published private(set) var isSearchingNewObservationUnitTerminology = false
    @Published private(set) var editingObservationId: String?
    @Published private(set) var editingObservationVersion: Int?
    @Published var editObservationDisplay = ""
    @Published var editObservationCode = ""
    @Published var editObservationValue = ""
    @Published var editObservationUnitCode = ""
    @Published var editObservationNotes = ""
    @Published private(set) var editingObservationLockedFields: LockedClinicalFields = []
    @Published var editObservationObservedAt = Date()
    @Published private(set) var editObservationCodeTerminologyResults: [HomeBaseTerminologyItem] = []
    @Published private(set) var editObservationUnitTerminologyResults: [HomeBaseTerminologyItem] = []
    @Published private(set) var isSearchingEditObservationCodeTerminology = false
    @Published private(set) var isSearchingEditObservationUnitTerminology = false
    @Published var newServicePrescribedAt = Date()
    @Published var newServiceStatus: PairedServicePrescriptionStatus = .prescribed
    @Published var newServiceCategory: PairedServicePrescriptionCategory = .visit
    @Published var newServicePriority: PairedServicePrescriptionPriority = .routine
    @Published var newServiceCodeSystem = "NTR"
    @Published var newServiceCode = ""
    @Published var newServiceName = ""
    @Published var newServiceClinicalQuestion = ""
    @Published var newServiceProvider = ""
    @Published var newServiceHasScheduledAt = false
    @Published var newServiceScheduledAt = Date()
    @Published var newServiceHasPerformedAt = false
    @Published var newServicePerformedAt = Date()
    @Published var newServiceHasReportReceivedAt = false
    @Published var newServiceReportReceivedAt = Date()
    @Published var newServiceOutcomeNote = ""
    @Published var newServiceRequestReference = ""
    @Published var newServiceSource: PairedPrescriptionSource = .manual
    @Published var newServiceDocumentRefs = ""
    @Published var newServiceNotes = ""
    @Published var newServiceItemsText = ""
    @Published var newProstheticPrescribedAt = Date()
    @Published var newProstheticStatus: PairedProstheticPrescriptionStatus = .prescribed
    @Published var newProstheticCategory: PairedProstheticPrescriptionCategory = .standard
    @Published var newProstheticISOCode = ""
    @Published var newProstheticDescription = ""
    @Published var newProstheticMeasures = ""
    @Published var newProstheticClinicalReason = ""
    @Published var newProstheticRegionalPrescriptionId = ""
    @Published var newProstheticSupplier = ""
    @Published var newProstheticHasCollaudoAt = false
    @Published var newProstheticCollaudoAt = Date()
    @Published var newProstheticCollaudoOutcome = ""
    @Published var newProstheticSource: PairedPrescriptionSource = .manual
    @Published var newProstheticDocumentRefs = ""
    @Published var newProstheticNotes = ""
    // S6 (Wave 5, ADR 0076 Classe A/D7-bis): documents archive, on-demand
    // preview/share, upload with wire precheck, single-record FSE validation.
    @Published private(set) var attachments: [HomeBaseAttachmentSummary] = []
    @Published private(set) var attachmentsPatientId: String?
    // An empty array is not evidence that the archive has been read.
    @Published private(set) var attachmentsLoadState: ClinicalWorkspaceLoadState = .idle
    private var activeAttachmentsLoadID: UUID?
    private var attachmentsLoadingPatientID: String?
    private var attachmentPreviewRequest = UUID()
    @Published private(set) var selectedAttachmentDetail: HomeBaseAttachmentDetail?
    @Published private(set) var attachmentShareURL: URL?
    @Published private(set) var fseDocumentValidationResult: HomeBaseFseDocumentValidationResponse?
    @Published private(set) var fseDocumentValidationTargetLabel: String?
    // "Nuovo controllo online" form provenance: manual by default, switched to
    // ai_suggestion only when precompiled from a follow-up suggestion (D13,
    // ADR 0073 form_prefill_only). Never set anywhere else.
    @Published private(set) var newCheckupSource = "manual"
    @Published private(set) var discoveryMessage: String?
    @Published private(set) var statusMessage: String?
    private var showingVisitDraftRefusal = false
    @Published private(set) var errorMessage: String? {
        didSet { showingVisitDraftRefusal = false }
    }
    @Published private(set) var connectionState: PairedPatientsConnectionState = .notLoaded {
        didSet { restoreObservationSends() }
    }
    @Published private(set) var reconciliationLine = "Scritture online dopo accesso operatore. Nessuna coda offline."

    /// The active typed 409 conflict, if a write was rejected because the record
    /// moved on the home-base. Drives the reconciliation banner; nil when clear.
    @Published private(set) var pendingConflict: VersionConflictPayload?

    /// Localized banner copy for `pendingConflict`, or nil when there is no conflict.
    var conflictPresentation: VersionConflictPresentation? {
        pendingConflict.map(VersionConflictPresentation.init)
    }
    @Published private(set) var isWorking = false
    @Published private(set) var canChangePatientSelection = true

    private let pairedStore: HomeBasePairedStore
    private let cacheStore: HomeBasePatientCacheStore
    private let automaticActions: AppleFoundationLaunchOverrides.AutomaticActions
    private var didPerformAutomaticActions = false
    private var diaryArchiveGeneration: String?
    private var sessionCookie: String? {
        didSet {
            guard oldValue != sessionCookie else { return }
            if sessionCookie == nil, !authenticatesMobileVisit { sessionEnded.send() }
            diaryArchiveGeneration = nil
            invalidateMobileVisitAuthority()
            discardCachedPatientPresentation()
        }
    }
    @Published private var lastPatientReadAt: Date?
    @Published private(set) var cacheMetadata: HomeBasePatientCacheMetadata?
    @Published private(set) var cachedPatientProfile: HomeBasePatientDetail?
    @Published private(set) var cachedProfileMetadata: HomeBasePatientCacheMetadata?
    @Published private(set) var cachedProfileLockedFields: Set<String> = []
    private var cacheExpiryTask: Task<Void, Never>?
    private var displayedCacheContext: HomeBasePatientCacheContext?
    private var cacheReadsInvalidated = false
    var cacheIsStale: Bool { cacheMetadata?.isStale == true || cachedProfileMetadata?.isStale == true }
    private var loginGeneration: UInt = 0
    let sessionEnded = PassthroughSubject<Void, Never>()
    private var authenticatesMobileVisit = false
    private(set) weak var openScale: ClinicalScaleDraft?
    private let clinicalSessionInvalidations = PassthroughSubject<Void, Never>()
    private var mobileVisitBackgroundObserver: AnyCancellable?
    private let mobileVisitStore: MobileVisitStore?
    private let mobileVisitUnlocker: (any MobileVisitUnlocking)?
    var mobileVisitClientFactory: (() -> HomeBasePatientsClient)?
    @Published private(set) var mobileVisitDraft: MobileVisitImport?
    private(set) lazy var mobileVisit: MobileVisitProductCoordinator? = {
        guard let store = mobileVisitStore ?? (try? MobileVisitStore.applicationStore()) else { return nil }
        return MobileVisitProductCoordinator(workspace: self, store: store,
            unlocker: mobileVisitUnlocker ?? MobileVisitLocalUnlock())
    }()
    @Published private(set) var resumedDiaryDate: Date?
    @Published var chartExit: ChartExit?
    private var isLeavingChart = false
    @Published private var diaryResumeFailure: (file: URL, canDiscard: Bool)?
    var canRetryDiaryDraft: Bool {
        guard let failure = diaryResumeFailure else { return false }
        return !hasNewEntryDraft && failure.file == diaryStorage?.file && hasStoredDiaryDraft
    }
    var canDiscardUnreadableDraft: Bool {
        canRetryDiaryDraft && diaryResumeFailure?.canDiscard == true
    }

    static let discardDiaryWarning = "Questo testo non è mai stato registrato nel diario. Se scarti la bozza, lo perdi."

    private var resumedDiaryFile: URL?
    private var newEntryDraftId = UUID().uuidString
    private var diaryCreateRetry = PairedCreateRetry<DiaryCreateIntent, HomeBaseEntryCreatePayload>()
    private var therapyCreateRetry = PairedCreateRetry<TherapyCreateIntent, HomeBaseTherapyCreatePayload>()
    @Published private var observationDraft = ObservationDraft()
    private var observationFeedback: ObservationFeedback?
    private var serviceCreateRetry = PairedCreateRetry<ServiceCreateIntent, HomeBaseServicePrescriptionCreatePayload>()
    private var newTherapyDrugCatalogTask: Task<Void, Never>?
    private var editTherapyDrugCatalogTask: Task<Void, Never>?
    private var exemptionCatalogTask: Task<Void, Never>?
    private var newObservationCodeTerminologyTask: Task<Void, Never>?
    private var newObservationUnitTerminologyTask: Task<Void, Never>?
    private var editObservationCodeTerminologyTask: Task<Void, Never>?
    private var editObservationUnitTerminologyTask: Task<Void, Never>?
    private var isDrugCatalogAvailable = true
    private var isExemptionCatalogAvailable = true
    private var isTerminologySearchAvailable = true
    private struct PatientDataRevisionKey: Equatable {
        let patientID: String?
        let loginGeneration: UInt
        let sessionCookie: String
        let credentials: HomeBasePairedCredentials
        let ambulatoryID: String?
        let serverURL: String
        let tlsPin: String
        var list: PatientDataRevisionKey {
            PatientDataRevisionKey(patientID: nil, loginGeneration: loginGeneration, sessionCookie: sessionCookie,
                credentials: credentials, ambulatoryID: ambulatoryID, serverURL: serverURL, tlsPin: tlsPin)
        }
    }
    private enum PatientDataTrigger { case manual, foreground, automatic }
    private enum PatientDataCheck { case unchanged, refreshed, deferred, unsupported, interrupted, failed, revoked }
    private var patientDataListBaseline: (key: PatientDataRevisionKey, revision: String)?
    private var patientDataCardBaseline: (key: PatientDataRevisionKey, revision: String)?
    private var patientDataRevisionUnsupported: PatientDataRevisionKey?
    @Published private(set) var patientDataRefreshPending = false {
        didSet { chartAwaitsPatientData = patientDataRefreshPending }
    }
    @Published private(set) var chartAwaitsPatientData = false
    private var isMarkingPatientDataRefresh = false
    private var patientDataRefreshID: UUID?
    private(set) var patientListIncludesDeleted = false
    @Published private(set) var isRefreshingPatientData = false
    var patientDataPollInterval: TimeInterval = 5
    var patientDataMaxBackoff: TimeInterval = 60
    private let dataSourceFactory: (@MainActor (PairedPatientsWorkspaceModel) -> any HomeBasePatientsDataSource)?
    private struct PatientLoadContext {
        let requestID: UUID
        let patientID: String?
        let workspaceGeneration: UInt
        let sessionCookie: String
        let credentials: HomeBasePairedCredentials
        let ambulatoryID: String?
        let serverURL: String
        let tlsPin: String
        let connectionState: PairedPatientsConnectionState
        let client: any HomeBasePatientsDataSource
        let masterKey: SymmetricKey?
    }
    private struct PatientWorkspacePayload {
        let detail: HomeBasePatientDetail
        let entries: [HomeBaseEntrySummary]
        let therapies: [HomeBaseTherapySummary]
        let checkups: [HomeBaseCheckupSummary]
        let observations: [HomeBaseObservationSummary]
        let services: [HomeBaseServicePrescriptionSummary]
        let serviceItems: [HomeBaseServicePrescriptionItemSummary]
        let prosthetics: [HomeBaseProstheticPrescriptionSummary]
    }
    private var activePatientLoadRequestID: UUID?
    private var workspaceGeneration: UInt = 0
    // A navigation read leaves the selected workspace editable until
    // commit. It owns no clinical writer, selection lease or persisted intent.
    private var navigationLoadRequestID: UUID?
    private enum NavigationDraftForm: CaseIterable, Hashable { case therapy, checkup, observation, service, prosthetic }
    private var navigationCleanDates: [NavigationDraftForm: [Date]] = [:]
    private var exclusiveOperationIDs: Set<UUID> = []
    // S3 (D3, lane PRREG): injectable seam for the "Prescrittivo regionale"
    // handoff action (clipboard + external URL). Defaults to the real
    // implementation; tests inject a spy instead of touching the system
    // pasteboard/browser.
    private let systemActions: SystemActionsPerforming

    /// The proactive capability gate. See `ClinicalCapabilityGate` for why it
    /// denies only what the host has actually reported as absent.
    ///
    /// It lives on this model, rather than being read from the capabilities
    /// store at each call site, because every clinical section already observes
    /// this model while only some of them are handed the store. A gate hanging
    /// off an object a view does not observe does not re-evaluate when the
    /// answer arrives, so those buttons would keep their stale enabled state
    /// until something unrelated redrew them.
    @Published private(set) var capabilityGate = ClinicalCapabilityGate()

    @Published private(set) var territorialPacks: TerritorialPackCapability?
    var showsLombardyFeatures: Bool { territorialPacks?.showsLombardyFeatures ?? true }

    func updateTerritorialPacks(_ packs: TerritorialPackCapability?) {
        territorialPacks = packs
    }

    func permitsCapability(_ key: String) -> Bool {
        capabilityGate.permits(key)
    }

    /// Called when the capabilities store settles. `nil` returns the model to
    /// "not yet known", which is what a disconnection means.
    func updateAvailableCapabilities(_ keys: Set<String>?) {
        let updated = ClinicalCapabilityGate(availableKeys: keys)
        guard capabilityGate != updated else { return }
        capabilityGate = updated
    }

    init(
        pairedStore: HomeBasePairedStore = .shared,
        cacheStore: HomeBasePatientCacheStore = .shared,
        dataSourceFactory: (@MainActor (PairedPatientsWorkspaceModel) -> any HomeBasePatientsDataSource)? = nil,
        systemActions: SystemActionsPerforming = SystemActions(),
        mobileVisitStore: MobileVisitStore? = nil, mobileVisitUnlocker: (any MobileVisitUnlocking)? = nil
    ) {
        #if DEBUG && os(iOS) && targetEnvironment(simulator)
        let syntheticVisit = MobileVisitSyntheticRuntime.shared
        self.mobileVisitStore = mobileVisitStore ?? syntheticVisit?.store
        self.mobileVisitUnlocker = mobileVisitUnlocker ?? syntheticVisit
        #else
        self.mobileVisitStore = mobileVisitStore
        self.mobileVisitUnlocker = mobileVisitUnlocker
        #endif
        self.pairedStore = pairedStore
        self.cacheStore = cacheStore
        #if DEBUG && os(iOS) && targetEnvironment(simulator)
        self.dataSourceFactory = dataSourceFactory ?? syntheticVisit.map { runtime in { _ in runtime.source } }
        self.mobileVisitClientFactory = syntheticVisit.map { runtime in { runtime.source } }
        #else
        self.dataSourceFactory = dataSourceFactory
        #endif
        self.systemActions = systemActions
        let launchOverrides = AppleFoundationLaunchOverrides.load()
        self.automaticActions = launchOverrides.automaticActions
        #if os(iOS)
        mobileVisitBackgroundObserver = NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)
            .sink { [weak self] _ in MainActor.assumeIsolated { self?.mobileVisit?.lock() } }
        #endif
        // Exact defaults also protect date-only drafts, without treating
        // the form's initial Date() values as user changes.
        defer { for form in NavigationDraftForm.allCases { markNavigationDatesClean(form) } }

        #if DEBUG
        // The synthetic click-map must not inspect a developer's real paired
        // token or encrypted patient cache. It seeds the clinical list/detail
        // models in performAutomaticActionsIfNeeded(), so keep this launch path
        // fully isolated from Keychain and Application Support.
        // Offline demo and the synthetic click-map share this path: neither may
        // touch a developer's real paired token or encrypted patient cache, and
        // neither needs to. Skipping loadSnapshot() is also what keeps the demo
        // free of the Keychain authorization panel that macOS raises on every
        // rebuild, since each ad-hoc signature is a new app to it.
        if AppleFoundationDemoMode.skipsStoredPairing {
            applyLaunchOverrides(launchOverrides)
            restoreCachedPatientList()
            return
        }
        #endif

        do {
            let snapshot = try pairedStore.loadSnapshot()
            self.serverURL = snapshot.settings.serverURL
            self.tlsPin = snapshot.settings.tlsPin
            self.pairedClientId = snapshot.settings.pairedClientId
            self.pairedClientToken = snapshot.pairedClientToken
            self.username = snapshot.settings.username
            self.ambulatoryId = snapshot.settings.ambulatoryId
        } catch {
            let settings = pairedStore.loadSettings()
            self.serverURL = settings.serverURL
            self.tlsPin = settings.tlsPin
            self.pairedClientId = settings.pairedClientId
            self.username = settings.username
            self.ambulatoryId = settings.ambulatoryId
            self.errorMessage = error.localizedDescription
        }
        applyLaunchOverrides(launchOverrides)
        restoreCachedPatientList()
    }

    #if DEBUG
    func configurePairedOnlineForTests(
        credentials: HomeBasePairedCredentials = HomeBasePairedCredentials(clientId: "test-client", clientToken: "test-token"),
        sessionCookie: String = "sid=test",
        operatorId: String? = nil,
        archiveGeneration: String? = "archive-a",
        masterKey: SymmetricKey? = nil,
        patients: [HomeBasePatientSummary] = [],
        selectedPatient: HomeBasePatientDetail? = nil,
        entries: [HomeBaseEntrySummary] = [],
        entriesListLoaded: Bool = false,
        therapies: [HomeBaseTherapySummary] = [],
        attachments: [HomeBaseAttachmentSummary] = [],
        attachmentListLoaded: Bool = false
    ) {
        self.pairedClientId = credentials.clientId
        self.pairedClientToken = credentials.clientToken
        self.sessionCookie = sessionCookie
        self.diaryArchiveGeneration = archiveGeneration
        self.operatorIdentity = operatorId.map { OperatorIdentity(userId: $0, displayName: nil, ambulatoryName: nil) }
        self.masterKey = masterKey
        self.patients = patients
        self.selectedPatient = selectedPatient
        self.entries = entries
        self.entriesPatientId = (entriesListLoaded || !entries.isEmpty) ? selectedPatient?.id : nil
        self.therapies = therapies
        self.attachments = attachments
        let listRead = attachmentListLoaded || !attachments.isEmpty
        self.attachmentsPatientId = listRead ? selectedPatient?.id : nil
        self.attachmentsLoadState = listRead ? .loaded : .idle
        self.connectionState = .pairedOnline
    }

    func applyPatientRefreshForSelectionTests(_ refreshedPatients: [HomeBasePatientSummary]) {
        patients = refreshedPatients
        reconcilePatientSelection(selectedPatientID, in: refreshedPatients)
    }

    func applyPatientRevisionRefreshForSelectionTests(_ refreshedPatients: [HomeBasePatientSummary]) {
        patients = refreshedPatients
        reconcilePatientSelection(selectedPatientID, in: refreshedPatients, invalidatingWorkspace: false)
    }

    func applyPatientTrashRefreshForSelectionTests(_ refreshedPatients: [HomeBasePatientSummary]) {
        patients = refreshedPatients
        clearSelectedPatientWorkspace()
    }
    #endif

    func performAutomaticActionsIfNeeded() async {
        guard !didPerformAutomaticActions else { return }
        didPerformAutomaticActions = true

        #if DEBUG && os(iOS) && targetEnvironment(simulator)
        if let synthetic = MobileVisitSyntheticRuntime.shared {
            serverURL = synthetic.configuration.serverURLString
            tlsPin = synthetic.configuration.tlsPin
            lastPatientReadAt = Date()
            ambulatoryId = "AMB-1"
            if ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_VISIT_OFFLINE"] == "1" {
                statusMessage = "Fixture sintetica senza sessione del computer. Apri Visita senza rete per gli appunti già conservati."
                return
            }
            configurePairedOnlineForTests(credentials: synthetic.credentials, sessionCookie: "mediflow_session=synthetic-prepared",
                operatorId: "synthetic-operator", masterKey: MobileVisitSyntheticRuntime.key, patients: synthetic.patients)
            statusMessage = "Solo dati sintetici: computer e autenticazione dispositivo simulati. Nessuna prova del Keychain fisico."
            return
        }
        #endif
        #if DEBUG
        if let seeded = Self.uiTestSeededPatients() {
            patients = seeded
            availableAmbulatories = Self.uiTestSeededAmbulatories()
            if ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_FORCE_CONFLICT"] == "1" {
                pendingConflict = Self.uiTestSeededConflict()
            }
            statusMessage = "Dati di test caricati."
            // Deep-link affordance: auto-open a seeded patient so the detail view
            // (scheda, diario, terapie, controlli, osservazioni) can be exercised
            // without tapping a row. Debug-only, never compiled into release.
            if let raw = ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_OPEN_PATIENT_INDEX"],
               let index = Int(raw), seeded.indices.contains(index) {
                await loadPatient(seeded[index])
            }
            return
        }
        #endif

        if automaticActions.autoDiscover {
            await discoverHomeBase()
        }

        if automaticActions.autoLogin {
            guard errorMessage == nil else { return }
            await login()
        }

        if !automaticActions.autoLogin && automaticActions.shouldAutoLoadPatients(hasActiveSession: sessionCookie != nil) {
            await loadPatients()
        }
    }

    #if DEBUG
    /// UI-test fixture: with MEDIFLOW_APPLE_UITEST_PATIENTS=1, seed a deterministic
    /// patient list instead of hitting the network, so the search / filter UI can be
    /// exercised without a paired home-base. Debug-only, never compiled into release.
    static func uiTestSeededPatients() -> [HomeBasePatientSummary]? {
        if AppleFoundationDemoMode.isDemoDataset {
            return AppleFoundationDemoMode.patients()
        }
        guard ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_PATIENTS"] == "1" else {
            return nil
        }
        let base = Date(timeIntervalSince1970: 1_750_000_000)
        let patients = [
            HomeBasePatientSummary(id: "uitest-1", firstName: "Xdemo", lastName: "Zcase",
                                   birthDate: nil, taxCode: "",
                                   isAdi: false, isArchived: false, version: 1, updatedAt: base,
                                   diagnoses: "[{\"code\":\"E11.9\",\"description\":\"Diabete tipo 2\"},{\"code\":\"I10\",\"description\":\"Ipertensione\"}]"),
            HomeBasePatientSummary(id: "uitest-2", firstName: "Xone", lastName: "Zsample",
                                   birthDate: nil, taxCode: "",
                                   isAdi: false, isArchived: false, version: 1,
                                   updatedAt: base.addingTimeInterval(-3600),
                                   diagnoses: "not-json"),
            HomeBasePatientSummary(id: "uitest-3", firstName: "Xunit", lastName: "Casoy",
                                   birthDate: nil, taxCode: "",
                                   isAdi: false, isArchived: true, version: 1,
                                   updatedAt: base.addingTimeInterval(-7200))
        ]
        if let rows = ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_LONG_WORKLIST"].flatMap(Int.init), rows > 0 {
            return patients + (1...rows).map { index in
                HomeBasePatientSummary(id: "uitest-scroll-\(index)", firstName: "Paziente",
                                       lastName: "Sintetico \(index)", birthDate: nil, taxCode: "",
                                       isAdi: false, isArchived: false, version: 1,
                                       updatedAt: base.addingTimeInterval(-Double(7200 + index)))
            }
        }
        return ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_SINGLE_PATIENT"] == "1"
            ? Array(patients.prefix(1))
            : patients
    }

    /// UI-test fixture detail for a seeded patient, so the patient-detail view can
    /// be exercised (exemptions, contacts, flags) without a paired home-base.
    static func uiTestSeededDetail(for patient: HomeBasePatientSummary) -> HomeBasePatientDetail? {
        if AppleFoundationDemoMode.isDemoDataset {
            return AppleFoundationDemoMode.detail(for: patient)
        }
        guard ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_PATIENTS"] == "1" else {
            return nil
        }
        let lockedAddress = ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_LOCKED_PATIENT_FIELDS"] == "1"
            ? "ENC:locked:uitest" : "Via Demo 1, Test"
        return HomeBasePatientDetail(
            id: patient.id, firstName: patient.firstName, lastName: patient.lastName,
            birthDate: Date(timeIntervalSince1970: 315_532_800),
            taxCode: patient.taxCode,
            address: lockedAddress, phone: "+39 00 0000001", caregiver: "Caregiver Test",
            exemptions: "[\"048\",\"C01\"]",
            diagnoses: "[{\"code\":\"E11.9\",\"description\":\"Diabete tipo 2\",\"system\":\"ICD-10\",\"date\":\"2026-01-01T00:00:00.000Z\"}]",
            monitoringProfile: "Profilo di monitoraggio test", statusReason: nil,
            notes: "Note cliniche di test.",
            aiSummary: "Quadro clinico stabile, terapia in corso ben tollerata.",
            documentInsights: "Referti recenti coerenti con il quadro noto, nessun nuovo reperto critico.",
            isAdi: patient.isAdi, isArchived: patient.isArchived, version: patient.version,
            ambulatoryId: "AMB-1", createdAt: nil, updatedAt: patient.updatedAt,
            allergies: ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_PATIENT_ALLERGIES"].map {
                $0 == "locked" ? "ENC:locked:uitest" : #"[{"substance":"Amoxicillina","reaction":"Orticaria","severity":"moderate"}]"#
            }
        )
    }

    /// UI-test fixture therapies (one per status) so the therapy status filter can
    /// be exercised without a paired home-base.
    static func uiTestSeededTherapies(patientId: String) -> [HomeBaseTherapySummary] {
        let base = Date(timeIntervalSince1970: 1_750_000_000)
        func make(_ id: String, drug: String, status: String) -> HomeBaseTherapySummary {
            HomeBaseTherapySummary(
                id: id, patientId: patientId, drugName: drug, aic: nil, atc: nil,
                activePrinciple: nil, dosage: "1 cp/die", motivation: nil,
                diagnosisCode: nil, diagnosisName: nil, status: status,
                startDate: base, endDate: nil, version: 1, createdAt: base, updatedAt: base,
                deletedAt: nil, deletionReason: nil
            )
        }
        return [
            make("therapy-active", drug: "Ramipril", status: "active"),
            make("therapy-suspended", drug: "Metformina", status: "suspended"),
            make("therapy-completed", drug: "Amoxicillina", status: "completed")
        ]
    }

    /// UI-test fixture checkups (one per status) so the checkup status filter can
    /// be exercised without a paired home-base.
    static func uiTestSeededCheckups(patientId: String) -> [HomeBaseCheckupSummary] {
        let base = Date(timeIntervalSince1970: 1_750_000_000)
        func make(_ id: String, title: String, status: String) -> HomeBaseCheckupSummary {
            HomeBaseCheckupSummary(
                id: id, patientId: patientId, date: base, title: title, notes: nil,
                status: status, source: nil, version: 1, createdAt: base, updatedAt: base,
                deletedAt: nil, deletionReason: nil
            )
        }
        return [
            make("checkup-pending", title: "Visita cardiologica", status: "pending"),
            make("checkup-completed", title: "Esame del sangue", status: "completed"),
            make("checkup-cancelled", title: "Controllo annullato", status: "cancelled")
        ]
    }

    /// UI-test fixture diary entries (one per type) so the diary type filter can
    /// be exercised without a paired home-base.
    static func uiTestSeededEntries(patientId: String) -> [HomeBaseEntrySummary] {
        let base = Date(timeIntervalSince1970: 1_750_000_000)
        func make(_ id: String, type: String, title: String) -> HomeBaseEntrySummary {
            HomeBaseEntrySummary(
                id: id, patientId: patientId, type: type, title: title, date: base,
                content: "Contenuto di test.", setting: nil, metadata: nil, attachments: nil,
                deletedAt: nil, deletionReason: nil, version: 1, createdAt: base, updatedAt: base
            )
        }
        return [
            make("entry-note", type: "note", title: "Nota clinica"),
            make("entry-visit", type: "visit", title: "Visita di controllo"),
            make("entry-phone", type: "phone", title: "Contatto telefonico")
        ]
    }

    static func uiTestSeededObservations(patientId: String) -> [HomeBaseObservationSummary] {
        let base = Date(timeIntervalSince1970: 1_750_000_000)
        func make(_ id: String, code: String, display: String, unit: String,
                  value: String, daysAgo: Double) -> HomeBaseObservationSummary {
            HomeBaseObservationSummary(
                id: id, patientId: patientId, codeSystem: "http://loinc.org", code: code,
                display: display, unitSystem: "http://unitsofmeasure.org", unitCode: unit,
                value: value, notes: nil, observedAt: base.addingTimeInterval(-daysAgo * 86400),
                source: "manual", version: 1, createdAt: nil, updatedAt: nil,
                deletedAt: nil, deletionReason: nil
            )
        }
        return [
            // Two weight readings of the same code: the newer one trends "rising".
            make("obs-weight-new", code: "29463-7", display: "Peso corporeo", unit: "kg", value: "82", daysAgo: 0),
            make("obs-weight-old", code: "29463-7", display: "Peso corporeo", unit: "kg", value: "80", daysAgo: 1),
            // Two heart-rate readings: the newer one trends "falling".
            make("obs-hr-new", code: "8867-4", display: "Frequenza cardiaca", unit: "/min", value: "72", daysAgo: 0),
            make("obs-hr-old", code: "8867-4", display: "Frequenza cardiaca", unit: "/min", value: "80", daysAgo: 1),
            // A single reading of another code: no predecessor, so no trend arrow.
            make("obs-glucose", code: "2339-0", display: "Glicemia", unit: "mg/dL", value: "95", daysAgo: 0)
        ]
    }

    static func uiTestSeededAmbulatories() -> [NetworkAmbulatorySummary] {
        [
            NetworkAmbulatorySummary(id: "AMB-1", name: "Ambulatorio Centrale", address: "Via Demo 1",
                                     type: "principale", isDefault: true, createdAt: nil),
            NetworkAmbulatorySummary(id: "AMB-2", name: "Ambulatorio Nord", address: "Via Alpha 9",
                                     type: "distaccato", isDefault: false, createdAt: nil)
        ]
    }

    static func uiTestSeededConflict() -> VersionConflictPayload {
        VersionConflictPayload(
            error: "Version conflict",
            code: "VERSION_CONFLICT",
            entity: "patient",
            recordId: "uitest-1",
            expectedVersion: 1,
            currentVersion: 2,
            currentUpdatedAt: "2026-06-29T10:15:00.000Z",
            currentState: "active",
            currentSnapshot: VersionConflictSnapshot(
                id: "uitest-1", patientId: nil, version: 2,
                updatedAt: "2026-06-29T10:15:00.000Z", deletedAt: nil, isArchived: false
            )
        )
    }
    #endif

    var pairingReplacementID: String? {
        pairedStore.loadSettings().pairedClientId.trimmedOrNil ?? pairedClientId.trimmedOrNil
            ?? pairedClientToken.trimmedOrNil.map { _ in "paired" }
    }

    var canConfirmPairing: Bool { !isWorking && !hasMobileVisitBlockingComposer && pendingConflict == nil }

    func acceptPairing(
        _ link: HomeBasePairingLink, replacing previousClientID: String?,
        redeem: @MainActor (HomeBasePairingLink) async throws -> HomeBasePairingConnection = { try await $0.redeem() }
    ) async throws {
        guard canConfirmPairing, pairingReplacementID == previousClientID else { throw HomeBasePairingError.contextChanged }
        let previous = pairedStore.loadSettings()
        let generation = loginGeneration
        let operation = beginExclusiveOperation()
        defer { finishExclusiveOperation(operation) }
        let connection = try await redeem(link)
        let credentials = connection.credentials
        guard !Task.isCancelled, loginGeneration == generation, previous == pairedStore.loadSettings(),
              !hasMobileVisitBlockingComposer, pendingConflict == nil else { throw HomeBasePairingError.contextChanged }
        let settings = HomeBasePairedSettings(
            serverURL: connection.origin.absoluteString, tlsPin: link.fingerprint, pairedClientId: credentials.clientId
        )
        do {
            try pairedStore.save(settings: settings, pairedClientToken: credentials.clientToken)
        } catch {
            throw HomeBasePairingError.storage
        }
        mobileVisit?.lock()
        clearOperatorSessionPresentation()
        serverURL = settings.serverURL
        tlsPin = settings.tlsPin
        pairedClientId = settings.pairedClientId
        pairedClientToken = credentials.clientToken
        username = settings.username
        ambulatoryId = settings.ambulatoryId
        connectionState = .notLoaded
        reconciliationLine = "Accedi per aprire l’archivio."
        lastPatientReadAt = nil
        statusMessage = "Dispositivo collegato."
    }

    func discoverHomeBase(
        for visit: MobileVisitContext? = nil, isCurrent: () -> Bool = { true },
        discover: () async throws -> HomeBaseDiscoveryCandidate = { try await HomeBaseBonjourDiscovery().discoverFirst() }
    ) async {
        guard !isWorking, !hasMobileVisitBlockingComposer, pendingConflict == nil else {
            errorMessage = MobileVisitError.occupied.localizedDescription
            return
        }
        let operation = beginExclusiveOperation()
        defer { finishExclusiveOperation(operation) }
        let login = loginGeneration
        let workspace = workspaceGeneration
        func current() -> Bool {
            !Task.isCancelled && loginGeneration == login && workspaceGeneration == workspace
                && !hasMobileVisitBlockingComposer && pendingConflict == nil && isCurrent()
        }
        errorMessage = nil
        discoveryMessage = nil
        do {
            let saved = try pairedStore.loadSnapshot()
            let candidate = try await discover()
            guard current() else { return }
            if visit == nil, saved.settings.pairedClientId.isEmpty, saved.pairedClientToken.isEmpty,
               pairedClientId.isEmpty, pairedClientToken.isEmpty, try pairedStore.loadSnapshot() == saved {
                serverURL = candidate.serverURLString
                tlsPin = ""
                discoveryMessage = candidate.reviewLine
                    + (candidate.tlsPin.map { " · Impronta candidata: \($0). Confrontala con quella mostrata sul Mac e inserisci l'impronta confermata." }
                        ?? " · Inserisci l'impronta mostrata sul Mac.")
                statusMessage = "Computer trovato in rete locale."
                return
            }
            guard serverURL == saved.settings.serverURL, tlsPin == saved.settings.tlsPin,
                  pairedClientId == saved.settings.pairedClientId, pairedClientToken == saved.pairedClientToken else {
                throw HomeBaseDiscoveryError.browseFailed
            }
            try await pairedStore.recoverAddress(candidate, saved: saved, visit: visit, isCurrent: current)
            if serverURL != candidate.serverURLString {
                serverURL = candidate.serverURLString
                connectionState = .notLoaded
                password = ""
                discoveryMessage = "Mac ritrovato. Accedi di nuovo per aprire la cartella."
            } else {
                discoveryMessage = "Il Mac abbinato è raggiungibile."
            }
        } catch {
            guard current() else { return }
            errorMessage = "Controlla che MediFlow sia aperto sul Mac abbinato e che i dispositivi siano sulla stessa rete."
        }
    }

    func login() async {
        _ = await login(protectingMobileVisitComposer: false)
    }

    private func login(protectingMobileVisitComposer: Bool) async -> Bool {
        guard !password.isEmpty else {
            errorMessage = "Inserisci la passphrase o il PIN precedente."
            return false
        }
        guard let credentials = pairedCredentials else {
            errorMessage = "Inserisci le credenziali paired rilasciate dal Mac."
            return false
        }
        let generation = beginLoginGeneration()
        let client = makeClient()
        let username = self.username.trimmedOrNil
        let password = self.password
        var authenticatedSession: String?
        await runTask({
            let result = try await client.login(
                username: username,
                password: password,
                credentials: credentials
            )
            guard !Task.isCancelled, self.loginGeneration == generation else {
                _ = try? await client.logout(credentials: credentials, sessionCookie: result.sessionCookie)
                return
            }
            if protectingMobileVisitComposer && self.hasMobileVisitBlockingComposer {
                _ = try? await client.logout(credentials: credentials, sessionCookie: result.sessionCookie)
                throw MobileVisitError.occupied
            }
            self.sessionCookie = result.sessionCookie
            self.diaryArchiveGeneration = result.archiveGeneration
            self.operatorIdentity = result.id.map {
                OperatorIdentity(
                    userId: $0,
                    displayName: result.displayName,
                    ambulatoryName: result.ambulatoryName
                )
            }
            self.unlockFieldCrypto(with: result, pin: password)
            if result.masterKey != nil { self.password = "" }
            self.resetCatalogAvailability()
            self.patients = []
            self.clearSelectedPatientWorkspace()
            self.connectionState = .notLoaded
            authenticatedSession = result.sessionCookie
            self.statusMessage = "Sessione operatore attiva. Caricamento dell’archivio in corso."
        }, canApplyFailure: { self.loginGeneration == generation })
        guard !Task.isCancelled, self.loginGeneration == generation,
              let authenticatedSession, self.sessionCookie == authenticatedSession else { return false }
        await loadPatients()
        return true
    }

    private struct PinPolicy: Decodable {
        let minLength: Int
        let maxLength: Int

        static let current: Self? = {
            guard let url = Bundle.module.url(forResource: "confirmation-pin", withExtension: "json"),
                  let data = try? Data(contentsOf: url) else { return nil }
            return try? JSONDecoder().decode(Self.self, from: data)
        }()
    }

    func changePin(currentPin: String, newPin: String) async {
        guard let masterKey else {
            errorMessage = "Cifratura non disponibile: riaccedi con il PIN operatore prima di cambiarlo."
            return
        }
        guard let sessionCookie, let credentials = pairedCredentials else {
            errorMessage = "Sessione operatore non attiva. Accedi di nuovo prima di cambiare il PIN."
            return
        }
        guard !currentPin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            errorMessage = "Inserisci il PIN attuale."
            return
        }
        guard let policy = PinPolicy.current else {
            errorMessage = "Formato del PIN non disponibile. Riapri l’app e riprova."
            return
        }
        guard (policy.minLength...policy.maxLength).contains(newPin.utf8.count),
              newPin.utf8.allSatisfy({ (48...57).contains($0) }) else {
            errorMessage = "Il PIN richiede da \(policy.minLength) a \(policy.maxLength) cifre."
            return
        }
        guard newPin != currentPin else {
            errorMessage = "Il nuovo PIN deve essere diverso dal PIN attuale."
            return
        }

        let salt = Data((0..<16).map { _ in UInt8.random(in: .min ... .max) })
        guard let wrappedMasterKey = CryptoService.wrapMasterKeyVersioned(
            masterKey,
            pin: newPin,
            salt: salt,
            version: CryptoService.currentKdfVersion
        ) else {
            errorMessage = "Cifratura della chiave non riuscita: il PIN non è stato modificato."
            return
        }

        // ADR 0106 retires local authority on success or an ambiguous
        // result. A reply from a retired generation cannot clear a newer login.
        let generation = loginGeneration
        await runTask {
            do {
                let acknowledgement = try await self.makeClient().changePin(
                    currentPin: currentPin,
                    newPin: newPin,
                    encryptedMasterKey: wrappedMasterKey,
                    salt: salt.base64EncodedString(),
                    credentials: credentials,
                    sessionCookie: sessionCookie
                )
                guard self.loginGeneration == generation else { return }
                guard acknowledgement.success else { throw HomeBaseClientError.contract }
                self.clearOperatorSessionPresentation()
                self.statusMessage = "PIN aggiornato. Accedi di nuovo con il nuovo PIN."
            } catch {
                guard self.loginGeneration == generation else { return }
                switch error {
                case HomeBaseClientError.pinChangeConflict, HomeBaseClientError.versionConflict:
                    // These typed conflicts confirm that this credential CAS lost.
                    throw error
                case HomeBaseClientError.httpStatus(let status, _) where [400, 401, 403, 429].contains(status):
                    // Confirmed admission/input denials keep their existing flow;
                    // a current 401 still revokes through runTask.
                    throw error
                default:
                    // Transport/cancellation, malformed ACK and untyped 409/5xx
                    // cannot exclude a committed CAS. Never infer a safe retry.
                    self.clearOperatorSessionPresentation()
                    self.statusMessage = "Esito del cambio PIN non confermato. Sessione bloccata: accedi di nuovo."
                }
            }
        }
    }

    enum OfflineExit: Equatable {
        case ready, unlockFailed, confirmProfile, confirmDiaryLoss
    }

    private var diaryStorage: (context: MobileVisitContext, file: URL)? {
        guard let archive = diaryArchiveGeneration, let patient = selectedPatient, let key = masterKey,
              let reader = try? mobileVisitReader(), let vault = mobileVisit?.vault,
              let context = try? reader.context(patientID: patient.id, archive: archive), context.isValid,
              let file = try? vault.store.draftURL(for: context, masterKey: key) else { return nil }
        return (context, file)
    }

    var hasStoredDiaryDraft: Bool {
        guard let file = diaryStorage?.file else { return false }
        return FileManager.default.fileExists(atPath: file.path)
    }

    func prepareOfflineExit(confirmedProfile: Bool = false, profileWasOpen: Bool = false) async -> OfflineExit {
        if !confirmedProfile && (hasOpenProfile || profileWasOpen) {
            return .confirmProfile
        }
        mobileVisit?.vault.cancelPendingWork()
        guard hasNewEntryDraft else { return .ready }
        guard let vault = mobileVisit?.vault else { return .unlockFailed }
        let draftID = newEntryDraftId
        let login = loginGeneration
        let key: SymmetricKey
        do { key = try await vault.authorizeDiary() }
        catch { return .unlockFailed }
        guard !Task.isCancelled, draftID == newEntryDraftId, login == loginGeneration else { return .unlockFailed }
        guard let storage = diaryStorage, mobileVisitDraft == nil else { return .confirmDiaryLoss }
        do {
            try saveDiaryDraft(in: vault.store, storage: storage, key: key)
            return .ready
        } catch { return .confirmDiaryLoss }
    }

    struct ChartExit {
        let patientName: String?
        let proceed: () -> Void
        let stay: () -> Void

        var message: String {
            "Ci sono modifiche\(patientName.map { " di \($0)" } ?? "") non registrate. Se continui, le perdi."
        }
    }

    private var holdsUnregisteredChanges: Bool {
        sessionCookie != nil && (hasNewEntryDraft || hasOpenProfile)
    }

    func leaveChart(or stay: @escaping () -> Void = {}, then proceed: @escaping () -> Void) {
        guard holdsUnregisteredChanges else { return proceed() }
        guard !isLeavingChart else { return stay() }
        isLeavingChart = true
        Task {
            defer { isLeavingChart = false }
            if mobileVisitDraft == nil, await prepareOfflineExit(confirmedProfile: true) == .ready, !hasOpenProfile { return proceed() }
            guard holdsUnregisteredChanges else { return stay() }
            chartExit = ChartExit(patientName: selectedPatient.map { "\($0.lastName) \($0.firstName)" }, proceed: proceed, stay: stay)
        }
    }

    private func saveDiaryDraft(in store: MobileVisitStore, storage: (context: MobileVisitContext, file: URL),
                                key: SymmetricKey) throws {
        let html = newEntryEditorDocument.renderedHTML
        guard ClinicalRichTextEditorDocument.load(html: html).renderedHTML == html else { throw MobileVisitError.storage }
        let draft = LocalDiaryDraft(context: storage.context, id: newEntryDraftId,
            date: resumedDiaryDate ?? Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970)),
            title: newEntryTitle, type: newEntryType.rawValue, html: html, attachmentIDs: newEntryAttachmentIds,
            transcript: newEntryVisitTranscript, response: newEntryVisitDraftResponse,
            retries: diaryCreateRetry.attempts.map { .init(intent: $0.intent, payload: MobileVisitEntryPayload($0.payload)) })
        try store.saveDraft(draft, at: storage.file, key: key)
        resumedDiaryFile = storage.file
        resumedDiaryDate = draft.date
    }

    func resumeDiaryDraft() async -> Bool {
        guard !hasNewEntryDraft, hasStoredDiaryDraft else { return true }
        guard let storage = diaryStorage, let vault = mobileVisit?.vault else { return false }
        let login = loginGeneration
        let draftID = newEntryDraftId
        do {
            let key = try await vault.authorizeDiary()
            guard !Task.isCancelled, login == loginGeneration, newEntryDraftId == draftID,
                  !hasNewEntryDraft, diaryStorage?.file == storage.file else { return false }
            let draft = try vault.store.readDraft(at: storage.file, key: key)
            guard draft.context == storage.context, let type = PairedDiaryEntryType(rawValue: draft.type),
                  draft.retries.allSatisfy({ $0.payload.id == draft.id }) else { throw MobileVisitError.invalidContext }
            diaryResumeFailure = nil
            errorMessage = nil
            newEntryDraftId = draft.id
            newEntryTitle = draft.title
            newEntryType = type
            newEntryEditorDocument = .load(html: draft.html)
            newEntryAttachmentIds = draft.attachmentIDs
            newEntryVisitTranscript = draft.transcript
            if let response = draft.response {
                newEntryVisitDraftResponse = response
                newEntryVisitDraftPatientId = draft.context.patientID
                newEntryVisitDraftMutationReference = newEntryVisitTranscriptMutationReference
                newEntryVisitDraftTranscriptDigest = Self.visitDraftTranscriptDigest(draft.transcript)
                newEntryVisitDraftReviewed = false
            }
            diaryCreateRetry.attempts = draft.retries.map { ($0.intent, $0.payload.payload) }
            resumedDiaryDate = draft.date
            resumedDiaryFile = storage.file
            return true
        } catch {
            if !Task.isCancelled, login == loginGeneration, newEntryDraftId == draftID,
               !hasNewEntryDraft, diaryStorage?.file == storage.file {
                switch error {
                case MobileVisitError.denied, MobileVisitError.locked, is CancellationError:
                    diaryResumeFailure = (storage.file, false)
                    errorMessage = "Bozza non sbloccata. Riprova a sbloccarla sul dispositivo."
                case MobileVisitError.preparingVisit, MobileVisitError.archiveUnavailable:
                    diaryResumeFailure = (storage.file, false)
                    errorMessage = error.localizedDescription
                default:
                    diaryResumeFailure = (storage.file, true)
                    errorMessage = "Non riesco a leggere la bozza sul dispositivo."
                }
            }
            return false
        }
    }

    @discardableResult private func removeDiaryDraft(at file: URL) -> Bool {
        do {
            try FileManager.default.removeItem(at: file)
            return true
        } catch {
            errorMessage = "Non ho potuto rimuovere la bozza dal dispositivo."
            return false
        }
    }

    func discardResumedDiaryDraft() {
        guard !isWorking, let file = resumedDiaryFile ?? (canDiscardUnreadableDraft ? diaryResumeFailure?.file : nil),
              file == diaryStorage?.file, removeDiaryDraft(at: file) else { return }
        errorMessage = nil
        invalidatePatientBoundNewEntryState()
        isDiaryComposerOpen = false
    }

    private func lockLocally() -> @Sendable () async -> Bool {
        let client = makeClient()
        let credentials = pairedCredentials
        let cookie = sessionCookie
        mobileVisit?.lock()
        clearOperatorSessionPresentation()
        statusMessage = "Sessione bloccata localmente. Logout remoto non confermato; accedi di nuovo per continuare."
        return {
            guard let cookie, let credentials else { return false }
            return (try? await client.logout(credentials: credentials, sessionCookie: cookie))?.success == true
        }
    }

    @discardableResult func lockForOfflineVisits() -> Task<Void, Never> {
        let logout = lockLocally()
        return Task { _ = await HomeBasePatientsClient.withTimeLimit(seconds: 3, operation: logout) }
    }

    func lockSessionNow() async {
        let operationID = beginExclusiveOperation()
        defer { finishExclusiveOperation(operationID) }
        let logout = lockLocally()
        let generation = loginGeneration
        guard await HomeBasePatientsClient.withTimeLimit(seconds: 3, operation: logout),
              loginGeneration == generation, sessionCookie == nil else { return }
        statusMessage = "Sessione bloccata. Accedi di nuovo per continuare."
    }

    // explicit lock and a current 401 revoke the same local presentation.
    // This synchronous helper never sends logout or changes device pairing/scope.
    private func clearOperatorSessionPresentation() {
        invalidateLoginGeneration()
        invalidatePatientLoadContext()
        errorMessage = nil
        pendingConflict = nil
        sessionCookie = nil
        masterKey = nil
        operatorIdentity = nil
        password = ""
        discardCachedPatientPresentation()
        clearSelectedPatientWorkspace()
        chartExit = nil
        patientDataRefreshPending = false
        patients = []
        availableAmbulatories = []
        resetNewPatientClinicalForms()
        cancelEditingPatient()
        editPatientFirstName = ""
        editPatientLastName = ""
        editPatientTaxCode = ""
        editPatientIdentifierType = "cf"
        editPatientHasEstimatedBirthYear = false
        editPatientBirthYear = ""
        editPatientAddress = ""
        editPatientPhone = ""
        editPatientCaregiver = ""
        editPatientNotes = ""
        editPatientDiagnoses = []
        editPatientExemptions = []
        editPatientIsAdi = false
        editPatientIsArchived = false
        newDiagnosisCode = ""
        newDiagnosisDescription = ""
        newExemptionCode = ""
        cancelCreatingPatient()
        newPatientFirstName = ""
        newPatientLastName = ""
        newPatientTaxCode = ""
        newPatientIdentifierType = "cf"
        newPatientHasEstimatedBirthYear = false
        newPatientBirthYear = ""
        newPatientHasBirthDate = false
        newPatientBirthDate = Date()
        newPatientBirthDateChosen = false
        newPatientAddress = ""
        newPatientPhone = ""
        newPatientCaregiver = ""
        connectionState = .sessionExpired
        reconciliationLine = "Sessione bloccata. Accedi di nuovo per leggere o scrivere."
    }

    func noteProfileUpdated(_ profile: HomeBaseAccountProfile, connection: ClinicalWorkspaceConnection.AccountIdentity) {
        guard nativeOperatorConnection?.accountIdentity == connection,
              let identity = operatorIdentity, identity.userId == profile.userId else { return }
        operatorIdentity = OperatorIdentity(
            userId: identity.userId,
            displayName: profile.displayName,
            ambulatoryName: profile.ambulatoryName
        )
    }

    /// Derive the field-crypto master key from the operator PIN + the wrapped key
    /// material returned by login (same as the web client). Kept only in memory.
    private func unlockFieldCrypto(with result: HomeBaseLoginResult, pin: String) {
        if let key = result.masterKey {
            masterKey = key
            return
        }
        guard let wrapped = result.encryptedMasterKey,
              let saltB64 = result.salt,
              let salt = Data(base64Encoded: saltB64) else {
            masterKey = nil
            return
        }
        masterKey = CryptoService.unwrapMasterKeyVersioned(blob: wrapped, pin: pin, salt: salt)
    }

    func loadPatients(includeDeleted: Bool = false) async {
        guard let sessionCookie else {
            errorMessage = "Esegui prima la login operatore."
            return
        }
        guard let credentials = pairedCredentials else {
            errorMessage = "Inserisci le credenziali paired rilasciate dal Mac."
            return
        }
        let selectionBeforeRefresh = selectedPatientID
        let scope = ambulatoryId.trimmedOrNil
        let server = serverURL
        let pin = tlsPin
        let generation = loginGeneration
        let cacheContext = patientCacheContext
        let client = makeClient()
        let requestIsCurrent = {
            self.sessionCookie == sessionCookie && self.pairedCredentials == credentials
                && self.ambulatoryId.trimmedOrNil == scope && self.serverURL == server
                && self.tlsPin == pin && self.loginGeneration == generation
                && self.patientCacheContext == cacheContext
        }
        await runTask({
            let listGeneration = self.workspaceGeneration
            let canPublishList = { requestIsCurrent() && self.workspaceGeneration == listGeneration }
            let summaries: [HomeBasePatientSummary]
            do {
                summaries = if includeDeleted {
                    try await client.fetchPatients(credentials: credentials, sessionCookie: sessionCookie,
                        ambulatoryId: scope, includeDeleted: true)
                } else {
                    try await client.fetchPatients(credentials: credentials, sessionCookie: sessionCookie,
                        ambulatoryId: scope, includeDiagnoses: true)
                }
            } catch {
                guard canPublishList() else { return }
                if !includeDeleted, Self.permitsCacheFallback(for: error), self.restoreCachedPatientList(markOffline: true) {
                    // The offline/stale banner carries the failure and freshness, instead of a generic error hiding it.
                    self.errorMessage = nil
                    return
                }
                self.invalidateCacheAfterReadFailure(error)
                self.statusMessage = "Sessione operatore attiva. Lettura dell’archivio non riuscita."
                throw error
            }
            guard canPublishList() else { return }
            self.discardCachedPatientPresentation()
            self.patients = summaries.map { PatientFieldCrypto.decryptSummary($0, masterKey: self.masterKey) }
            self.patientListIncludesDeleted = includeDeleted
            self.reconcilePatientSelection(selectionBeforeRefresh, in: self.patients)
            do {
                let ambulatories = try await client.fetchNetworkAmbulatories(
                    credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: scope)
                guard canPublishList() else { return }
                self.availableAmbulatories = ambulatories
            } catch {
                guard canPublishList() else { return }
                if case HomeBaseClientError.httpStatus(let status, _) = error, status == 401 || status == 403 {
                    // A revoked session/scope cannot mint a fresh offline snapshot, even on this secondary read.
                    self.invalidateCacheAfterReadFailure(error)
                    if status == 401 {
                        // revoke while this read is known current. Clearing
                        // the workspace invalidates runTask's later failure epoch.
                        self.applyPatientLoadFailure(error)
                    } else {
                        self.patients = []
                        self.clearSelectedPatientWorkspace()
                    }
                    throw error
                }
                // Other picker failures do not change the completed patient read.
            }
            guard canPublishList() else { return }
            do {
                try self.persistPairing()
                if !includeDeleted, let cacheContext, self.patientCacheStorageEnabled {
                    try self.cacheStore.savePatientList(summaries, context: cacheContext)
                    self.cacheReadsInvalidated = false
                }
            } catch {
                self.errorMessage = "Pazienti caricati, ma il salvataggio locale non è riuscito: \(error.localizedDescription)"
            }
            self.connectionState = .pairedOnline
            if self.patientDataRefreshPending { self.patientDataRefreshPending = false }
            self.reconciliationLine = "Lettura online completata. Scritture con sessione operatore."
            self.lastPatientReadAt = Date()
            let visibleCount = includeDeleted ? self.patients.filter { $0.deletedAt != nil }.count : self.patients.count
            self.statusMessage = visibleCount == 0
                ? (includeDeleted ? "Nessun paziente nel cestino." : "Nessun paziente nello scope corrente.")
                : "\(visibleCount) pazienti caricati in lettura."
        }, canApplyFailure: requestIsCurrent)
    }

    func loadPatientTrash() async {
        await loadPatients(includeDeleted: true)
        clearSelectedPatientWorkspace()
    }

    func loadPatient(_ patient: HomeBasePatientSummary) async {
        guard canChangePatientSelection else { return }
        if selectedPatient?.id != patient.id {
            invalidateAttachmentPatientState()
        }
        #if DEBUG
        var fixturePatient = patient
        if AppleFoundationDemoMode.isDemoDataset, selectedPatientID == patient.id,
           ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_CHART_RELOAD"] == "1" {
            fixturePatient = HomeBasePatientSummary(
                id: patient.id, firstName: patient.firstName, lastName: patient.lastName,
                birthDate: patient.birthDate, taxCode: patient.taxCode, isAdi: patient.isAdi,
                isArchived: patient.isArchived, version: patient.version + 1, updatedAt: patient.updatedAt,
                diagnoses: #"[{"code":"TEST-R1","description":"Diagnosi inventata ricaricata: contenuto descrittivo più lungo, per verificare la posizione della riga dopo la nuova lettura della cartella."},{"code":"TEST-R2","description":"Seconda diagnosi inventata ricaricata con una descrizione che occupa più righe nel riepilogo clinico."},{"code":"TEST-R3","description":"Terza diagnosi inventata ricaricata: nessun dato clinico reale e nessuna scrittura sul database."}]"#)
        }
        if let detail = Self.uiTestSeededDetail(for: fixturePatient) {
            setSelectedPatient(detail)
            entries = Self.uiTestSeededEntries(patientId: patient.id)
            entriesPatientId = patient.id
            therapies = Self.uiTestSeededTherapies(patientId: patient.id)
            checkups = Self.uiTestSeededCheckups(patientId: patient.id)
            observations = Self.uiTestSeededObservations(patientId: patient.id)
            patientReportURL = nil
            patientFHIRExportURL = nil
            attachments = []
            dismissAttachmentDetail()
            fseDocumentValidationResult = nil
            fseDocumentValidationTargetLabel = nil
            return
        }
        #endif
        // Cached profiles use a separate read-only presentation, never the online workspace.
        if connectionState == .cached || connectionState == .pairedOfflineDegraded {
            restoreCachedPatientProfile(patientID: patient.id)
            return
        }
        guard let context = beginPatientLoad(patientID: patient.id, clearingWorkspace: true) else { return }
        errorMessage = nil
        pendingConflict = nil
        do {
            let payload = try await fetchPatientWorkspace(context, isCurrent: { self.canPublishPatientLoad(context) })
            guard canPublishPatientLoad(context) else { return }
            publishPatientWorkspace(payload, context: context)
            statusMessage = "Dettaglio \(patient.lastName) aperto."
            finishCurrentPatientLoad()
        } catch {
            guard canPublishPatientLoad(context) else { return }
            finishCurrentPatientLoad()
            if Self.permitsCacheFallback(for: error), restoreCachedPatientList(markOffline: true) {
                restoreCachedPatientProfile(patientID: patient.id)
                return
            }
            invalidateCacheAfterReadFailure(error)
            applyPatientLoadFailure(error)
        }
    }

    var navigationAvailability: ClinicalNavigationAvailability {
        guard connectionState == .pairedOnline, sessionCookie != nil,
              pairedCredentials != nil, masterKey != nil else { return .locked }
        guard !isWorking, canChangePatientSelection, pendingConflict == nil,
              !hasNavigationBlockingDraft else { return .busy }
        return .ready
    }

    /// Resolve only through the currently paired reader. In particular,
    /// loadPatients()/beginPatientLoad(clearingWorkspace:) would clear the old
    /// draft before the target has been validated, so neither is used here.
    func openNavigationPatient(
        id: String, section: ClinicalNavigationPatientSection,
        isCurrent: @escaping @MainActor () -> Bool
    ) async -> ClinicalNavigationPatientResult {
        guard isCurrent(), !Task.isCancelled else { return .superseded }
        guard ClinicalNavigationURL.isValidPatientID(id),
              let targetSection = PatientWorkspaceSection(rawValue: section.rawValue) else { return .notFound }
        guard navigationAvailability == .ready, let sessionCookie, let credentials = pairedCredentials else {
            return .blocked
        }
        let requestID = UUID()
        navigationLoadRequestID = requestID
        let loginGeneration = self.loginGeneration
        let selectedID = selectedPatientID
        let selectedDetail = selectedPatient
        let context = PatientLoadContext(
            requestID: requestID, patientID: id, workspaceGeneration: workspaceGeneration,
            sessionCookie: sessionCookie, credentials: credentials,
            ambulatoryID: ambulatoryId.trimmedOrNil, serverURL: serverURL, tlsPin: tlsPin,
            connectionState: connectionState, client: makeClient(), masterKey: masterKey
        )
        // Any intervening model mutation supersedes this optional intent. This
        // includes draft A -> B -> A, a new operation, conflict or manual section
        // change; comparing only the final draft text/selection would miss them.
        var interveningMutation = false
        let observation = objectWillChange.sink { [unowned self] in
            if !isMarkingPatientDataRefresh { interveningMutation = true }
        }
        defer {
            observation.cancel()
            if navigationLoadRequestID == requestID { navigationLoadRequestID = nil }
        }
        let canApply = {
            isCurrent() && !Task.isCancelled && !interveningMutation
                && self.navigationLoadRequestID == requestID
                && self.loginGeneration == loginGeneration
                && self.workspaceGeneration == context.workspaceGeneration
                && self.sessionCookie == context.sessionCookie && self.pairedCredentials == context.credentials
                && self.ambulatoryId.trimmedOrNil == context.ambulatoryID
                && self.serverURL == context.serverURL && self.tlsPin == context.tlsPin
                && self.selectedPatientID == selectedID && self.selectedPatient == selectedDetail
                && self.navigationAvailability == .ready
        }
        do {
            let payload = try await fetchPatientWorkspace(context, isCurrent: canApply)
            guard canApply() else { return .superseded }
            guard payload.detail.id == id else { return .failed }
            // The entire read has completed. No await occurs between this last
            // currentness check and the ordinary workspace publication.
            observation.cancel()
            invalidatePatientLoadContext()
            clearSelectedPatientWorkspace(preservingSelectionID: id)
            errorMessage = nil
            publishPatientWorkspace(payload, context: context)
            activePatientSection = targetSection
            statusMessage = "Cartella aperta dal collegamento."
            return .opened
        } catch {
            guard canApply() else { return .superseded }
            if case HomeBaseClientError.httpStatus(let status, _) = error {
                if status == 404 { return .notFound }
                if status == 401 || status == 403 {
                    // Retain the ordinary denial/session handling, without
                    // creating an offline fallback or clearing a draft on a 404.
                    invalidateCacheAfterReadFailure(error)
                    applyPatientLoadFailure(error)
                }
            }
            return .failed
        }
    }

    /// Conservative navigation guard: an open editor, non-default choice,
    /// date-only change or any text/reference is a draft, even before it can save.
    private var hasNavigationBlockingDraft: Bool {
        hasOpenProfile || !newEntryTitle.isEmpty || !newEntryVisitTranscript.isEmpty
            || !newEntryDocumentIsClear || !newEntryAttachmentIds.isEmpty
            || newEntryVisitDraftResponse != nil || newEntryVisitDraftReviewed || newEntryType != .note
    }

    private var newEntryDocumentIsClear: Bool {
        isDiaryComposerOpen ? newEntryEditorDocument.blocks.isEmpty : newEntryEditorDocument.isEffectivelyEmpty
    }

    var hasOpenProfile: Bool {
        if isCreatingPatient || isEditingPatient || isEditingPatientArchive || editingEntryId != nil || editingTherapyId != nil
            || editingCheckupId != nil || editingObservationId != nil || pendingFHIRWarningValidation != nil
            || openScale?.answers.isEmpty == false {
            return true
        }
        // Patient creation/profile fields remain populated after save/cancel.
        // Their active editors are guarded above; retained inactive values are
        // not a new draft. Inline clinical composers remain guarded below.
        if [
            newTherapyDrugName, newTherapyAIC, newTherapyATC, newTherapyActivePrinciple,
            newTherapyDosage, newTherapyMotivation, newTherapyDiagnosisCode,
            newCheckupTitle, newCheckupNotes, newObservationDisplay, newObservationCode,
            newObservationValue, newObservationUnitCode, newObservationNotes,
            newServiceCode, newServiceName, newServiceClinicalQuestion, newServiceProvider,
            newServiceOutcomeNote, newServiceRequestReference, newServiceDocumentRefs,
            newServiceNotes, newServiceItemsText, newProstheticISOCode, newProstheticDescription,
            newProstheticMeasures, newProstheticClinicalReason, newProstheticRegionalPrescriptionId,
            newProstheticSupplier, newProstheticCollaudoOutcome, newProstheticDocumentRefs, newProstheticNotes
        ].contains(where: { !$0.isEmpty }) { return true }
        if newTherapyStatus != .active || newTherapyHasEndDate
            || newCheckupStatus != .pending || newCheckupSource != "manual"
            || newServiceStatus != .prescribed || newServiceCategory != .visit || newServicePriority != .routine
            || newServiceCodeSystem != "NTR" || newServiceSource != .manual
            || newServiceHasScheduledAt || newServiceHasPerformedAt || newServiceHasReportReceivedAt
            || newProstheticStatus != .prescribed || newProstheticCategory != .standard
            || newProstheticHasCollaudoAt || newProstheticSource != .manual { return true }
        return NavigationDraftForm.allCases.contains { navigationDates($0) != navigationCleanDates[$0] }
    }

    private func navigationDates(_ form: NavigationDraftForm) -> [Date] {
        switch form {
        case .therapy: [newTherapyStartDate, newTherapyEndDate]
        case .checkup: [newCheckupDate]
        case .observation: [newObservationObservedAt]
        case .service: [newServicePrescribedAt, newServiceScheduledAt, newServicePerformedAt, newServiceReportReceivedAt]
        case .prosthetic: [newProstheticPrescribedAt, newProstheticCollaudoAt]
        }
    }

    private func markNavigationDatesClean(_ form: NavigationDraftForm) {
        navigationCleanDates[form] = navigationDates(form)
    }

    /// Refetch the selected patient and all sub-resources after a version conflict,
    /// so the operator sees the current home-base state before reapplying. The safe,
    /// no-clobber resolution: it reloads, it does not auto-overwrite the other edit.
    func reloadAfterConflict() async {
        #if DEBUG
        if Self.isUITestSeeded {
            pendingConflict = nil
            statusMessage = "Dati ricaricati."
            return
        }
        #endif
        guard let current = selectedPatient else {
            pendingConflict = nil
            return
        }
        let editorID = editingEntryDraftID
        guard let context = beginPatientLoad(patientID: current.id, clearingWorkspace: false) else { return }
        do {
            let payload = try await fetchPatientWorkspace(context, isCurrent: { self.canPublishPatientLoad(context) })
            guard canPublishPatientLoad(context) else { return }
            publishPatientWorkspace(payload, context: context)
            // Refresh the comparison, never the operator's text or CAS
            // version. Acceptance is a separate, local-only review action.
            if editingEntryDraftID == editorID, editingEntryRequiresReconciliation {
                prepareEditingEntryReview(from: payload.entries)
            }
            pendingConflict = nil
            errorMessage = nil
            statusMessage = editingEntryRequiresReconciliation
                ? "Dati aggiornati. Confronta la voce corrente con la bozza prima di salvare."
                : "Dati aggiornati dal computer. Riapplica la modifica."
            finishCurrentPatientLoad()
        } catch {
            guard canPublishPatientLoad(context) else { return }
            finishCurrentPatientLoad()
            applyPatientReloadFailure(error)
        }
    }

    /// Clear the conflict banner without reloading (operator chose to ignore it).
    func dismissConflict() {
        pendingConflict = nil
    }

    /// A18: switch the active ambulatory scope. Updates the id used by every read
    /// and reloads the patient list so the new scope takes effect.
    func selectAmbulatory(_ id: String) {
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != ambulatoryId else { return }
        leaveChart {
            self.ambulatoryId = trimmed
            #if DEBUG
            if Self.isUITestSeeded {
                self.statusMessage = "Scope attivo: \(trimmed)."
                return
            }
            #endif
            Task { await self.loadPatients() }
        }
    }

    func loadSelectedPatientEntries() async {
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        await runTask {
            self.entries = try await self.fetchDecryptedEntries(
                patientId: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.entriesPatientId = patientId
            self.cancelEditingEntry()
            self.statusMessage = "\(self.entries.count) voci diario caricate."
        }
    }

    func createEntryForSelectedPatient() async {
        guard canCreateEntry else { return }
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        let submitted = newDiarySnapshot
        let draftID = newEntryDraftId
        let mobileBinding = mobileVisitDraft
        let transcriptMutation = newEntryVisitTranscriptMutationReference
        let scope = ambulatoryId.trimmedOrNil
        let title = submitted.title.trimmedOrNil
        let type = submitted.type.rawValue
        // Non-negotiable (D11): the sealed content is ALWAYS the transcoder's
        // render of the editor model, never raw operator input.
        let content = submitted.document.renderedHTML
        let attachmentIds = Array(submitted.attachmentIDs)
        let patientAttachmentIds = Set(self.attachments.map(\.id))
        let attachmentCacheMatchesPatient = attachmentsPatientId == patientId
        var isCurrent: () -> Bool = { false }
        await runTask({
            // Capture after runTask acquires its own workspace generation.
            isCurrent = self.diaryWriteCurrentness(patientID: patientId, cookie: sessionCookie, credentials: credentials)
            guard let masterKey = self.masterKey else { throw PairedCryptoError.keyUnavailable }
            guard attachmentIds.isEmpty || attachmentCacheMatchesPatient else {
                throw PairedCryptoError.attachmentCacheUnavailable
            }
            @MainActor func preparePayload() throws -> HomeBaseEntryCreatePayload {
                let attachmentReferences = try ClinicalFieldCrypto.sealEntryAttachmentReferences(
                    patientAttachmentIds: patientAttachmentIds,
                    referencedAttachmentIds: attachmentIds,
                    masterKey: masterKey
                )
                return HomeBaseEntryCreatePayload(id: draftID, type: type, title: try self.sealField(title),
                    date: mobileBinding?.visitDate ?? self.resumedDiaryDate ?? Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970)),
                    content: try self.sealField(content) ?? "", attachmentReferences: attachmentReferences)
            }
            let intent = DiaryCreateIntent(type: type, title: title, content: content, attachmentIDs: submitted.attachmentIDs)
            var payload = try mobileBinding == nil
                ? self.diaryCreateRetry.prepare(intent, make: preparePayload)
                : preparePayload()
            if let mobileBinding {
                guard self.mobileVisitContextIsCurrent(mobileBinding.context), let vault = self.mobileVisit?.vault else {
                    throw MobileVisitError.invalidContext
                }
                let digest = Data(SHA256.hash(data: try JSONEncoder().encode([title ?? "", type, content] + attachmentIds.sorted())))
                payload = try vault.beginSubmission(mobileBinding, candidate: payload, composerDigest: digest)
            } else if let file = self.resumedDiaryFile {
                guard let vault = self.mobileVisit?.vault else { throw MobileVisitError.locked }
                @MainActor func stopRegistration(_ message: String) {
                    guard isCurrent(), self.newEntryDraftId == draftID, self.resumedDiaryFile == file else { return }
                    let unchanged = self.newDiarySnapshot == submitted && self.hasNewEntryDraft
                        && self.newEntryVisitTranscriptMutationReference == transcriptMutation
                    self.errorMessage = unchanged ? message + " Il testo è ancora nel diario." : message
                }
                let key: SymmetricKey
                do { key = try await vault.authorizeDiary() }
                catch {
                    switch error {
                    case MobileVisitError.preparingVisit, MobileVisitError.archiveUnavailable, MobileVisitError.missingKey:
                        stopRegistration(error.localizedDescription)
                    case MobileVisitError.locked, is CancellationError:
                        stopRegistration("Sblocco annullato. Riprova a sbloccare la bozza.")
                    default:
                        stopRegistration("Sblocco non riuscito. Riprova a sbloccare la bozza.")
                    }
                    return
                }
                guard isCurrent(), self.newEntryDraftId == draftID, let storage = self.diaryStorage,
                      storage.file == file, self.resumedDiaryFile == file else { throw MobileVisitError.invalidContext }
                guard self.newDiarySnapshot == submitted,
                      self.newEntryVisitTranscriptMutationReference == transcriptMutation else { throw MobileVisitError.changed }
                do { try self.saveDiaryDraft(in: vault.store, storage: storage, key: key) }
                catch {
                    stopRegistration("Bozza non salvata sul dispositivo. Controlla lo spazio disponibile e riprova.")
                    return
                }
            }
            let acknowledgement = try await self.makeClient().createEntry(patientId: patientId, payload: payload,
                credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: scope)
            guard isCurrent(), self.newEntryDraftId == draftID else { return }
            if let mobileBinding {
                guard let vault = self.mobileVisit?.vault else { throw MobileVisitError.locked }
                try vault.acknowledge(mobileBinding, id: acknowledgement.id, version: acknowledgement.version)
                let entry = try await self.makeClient().fetchEntry(patientId: patientId, entryId: draftID,
                    credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: scope)
                guard isCurrent(), self.newEntryDraftId == draftID else { return }
                try vault.confirm(mobileBinding, entry: entry)
                self.mobileVisitDraft = nil
            }
            if let file = self.resumedDiaryFile { self.removeDiaryDraft(at: file) }
            self.resumedDiaryFile = nil
            self.resumedDiaryDate = nil
            let unchanged = self.newDiarySnapshot == submitted
                && self.newEntryVisitTranscriptMutationReference == transcriptMutation
            if unchanged {
                self.newEntryTitle = ""
                self.newEntryType = .note
                self.newEntryEditorDocument = ClinicalRichTextEditorDocument()
                self.newEntryAttachmentIds = []
                self.newEntryVisitDraftPatientId = nil
                if self.mobileVisitComposerIsEmpty, self.mobileVisitDraft == nil {
                    self.isDiaryComposerOpen = false
                }
            }
            // The acknowledged ID belongs to the saved entry. Any later local
            // text remains an explicitly unsaved new draft, never auto-submitted.
            self.diaryCreateRetry = .init()
            self.newEntryDraftId = UUID().uuidString
            self.statusMessage = unchanged ? "Voce diario inviata al computer."
                : "Voce inviata. Le modifiche successive restano in una nuova bozza non salvata."
            do {
                let entries = try await self.fetchDecryptedEntries(
                    patientId: patientId,
                    credentials: credentials,
                    sessionCookie: sessionCookie,
                    ambulatoryId: scope
                )
                guard isCurrent() else { return }
                self.entries = entries
                self.entriesPatientId = patientId
            } catch {
                guard isCurrent() else { return }
                // A confirmed save does not turn session expiry into a refresh-only warning.
                if case HomeBaseClientError.httpStatus(401, _) = error { throw error }
                self.errorMessage = "Voce inviata, ma aggiornamento diario non riuscito: \(error.localizedDescription)"
            }
        }, canApplyFailure: { isCurrent() })
    }

    func makeScaleDraft(_ definition: ClinicalScaleDefinition) -> ClinicalScaleDraft? {
        guard let patient = selectedPatient, patient.isArchived != true, patient.deletedAt == nil else { return nil }
        let draft = ClinicalScaleDraft(definition: definition, patient: patient,
            connectionIdentity: clinicalWorkspaceConnection?.identity)
        openScale = draft
        return draft
    }

    @discardableResult
    func submitScale(_ draft: ClinicalScaleDraft, answers: [String: Int]) async -> Bool {
        let submission: ClinicalScaleSubmission
        do {
            submission = try ClinicalScales.prepareSubmission(definition: draft.definition, answers: answers)
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
        let definition = submission.definition
        let result = submission.result
        let content = ClinicalRichText.render(document: ClinicalRichText.parse(
            html: ClinicalScales.contentSummary(definition: definition, result: result)))
        let patientID = draft.patientID
        #if DEBUG
        if Self.isUITestSeeded {
            do {
                guard let patient = patients.first(where: { $0.id == patientID }) else {
                    throw ClinicalScaleDraftError.unavailable
                }
                try draft.validate(patientID: patient.id, isArchived: patient.isArchived, deletedAt: patient.deletedAt)
                let base = Date(timeIntervalSince1970: 1_750_000_000)
                if selectedPatient?.id == patientID {
                    entries.insert(HomeBaseEntrySummary(
                        id: "scale-\(definition.id)-\(result.score)", patientId: patientID, type: "scale",
                        title: definition.title, date: base, content: content, setting: nil,
                        metadata: submission.metadataJSON, attachments: nil, deletedAt: nil, deletionReason: nil,
                        version: 1, createdAt: base, updatedAt: base), at: 0)
                }
                statusMessage = "Valutazione \(definition.title) registrata per \(draft.patientLabel): \(result.score)/\(definition.maxScore)."
                return true
            } catch {
                errorMessage = error.localizedDescription
                return false
            }
        }
        #endif
        guard let connection = clinicalWorkspaceConnection, connection.identity == draft.connectionIdentity else {
            errorMessage = ClinicalScaleDraftError.connectionChanged.localizedDescription
            return false
        }
        let isCurrent = { self.clinicalWorkspaceConnection?.identity == connection.identity && !Task.isCancelled }
        var acknowledged = false
        await runTask({
            guard isCurrent() else { throw ClinicalScaleDraftError.connectionChanged }
            let patient: HomeBasePatientDetail
            do {
                patient = try await connection.dataSource.fetchPatient(id: patientID, credentials: connection.credentials,
                    sessionCookie: connection.sessionCookie, ambulatoryId: connection.ambulatoryId)
            } catch HomeBaseClientError.httpStatus(404, _) {
                throw ClinicalScaleDraftError.unavailable
            }
            guard isCurrent() else { throw ClinicalScaleDraftError.connectionChanged }
            try draft.validate(patientID: patient.id, isArchived: patient.isArchived, deletedAt: patient.deletedAt)
            let payload = try draft.request(answers: answers) {
                HomeBaseEntryCreatePayload(id: draft.id.uuidString, type: "scale",
                    title: try self.sealField(definition.title), date: Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970)),
                    content: try self.sealField(content) ?? "",
                    metadata: try self.sealStructuredField(submission.metadataJSON))
            }
            let receipt = try await connection.dataSource.createEntry(patientId: patientID, payload: payload,
                credentials: connection.credentials, sessionCookie: connection.sessionCookie,
                ambulatoryId: connection.ambulatoryId)
            guard receipt.id == payload.id else { throw HomeBaseClientError.contract }
            acknowledged = true
            guard isCurrent() else { return }
            self.statusMessage = receipt.idempotent == true
                ? "Valutazione già registrata per \(draft.patientLabel): \(result.score)/\(definition.maxScore)."
                : "Valutazione \(definition.title) registrata per \(draft.patientLabel): \(result.score)/\(definition.maxScore)."
            guard self.selectedPatient?.id == patientID else { return }
            let entries = try await self.fetchDecryptedEntries(patientId: patientID, credentials: connection.credentials,
                sessionCookie: connection.sessionCookie, ambulatoryId: connection.ambulatoryId)
            guard isCurrent(), self.selectedPatient?.id == patientID else { return }
            self.entries = entries
            self.entriesPatientId = patientID
        }, canApplyFailure: isCurrent)
        return acknowledged
    }

    func startEditingEntry(_ entry: HomeBaseEntrySummary) {
        guard canMutateEntry(entry) else { return }
        // Reopening the same row is not consent to discard its draft.
        guard editingEntryId != entry.id else { return }
        editingEntryDraftID = UUID()
        editingEntryRequiresReconciliation = false
        editingEntryRemoteReview = nil
        editingEntryId = entry.id
        editingEntryVersion = entry.version
        editingEntryLockedFields = entry.lockedFields
        editEntryTitle = entry.title
        editEntryType = PairedDiaryEntryType(rawValue: entry.type)
        // Existing voices open through the transcoder's parse (D11): any
        // structure the editor's simpler model cannot represent losslessly
        // (mixed inline styles, nested lists/blockquotes, an unclosed/crossed
        // tag the web sanitizer preserved) degrades to a preserved, literal-text
        // block instead of being silently rewritten or dropped.
        editEntryEditorDocument = ClinicalRichTextEditorDocument.load(html: entry.content)
        let originalAttachmentIds = Set(HomeBaseEntryAttachmentReferencesCodec.decode(entry.attachments))
        editEntryAttachmentIds = originalAttachmentIds
        editingEntryOriginalAttachmentIds = originalAttachmentIds
        editingEntryOriginalContent = entry.content
        statusMessage = "Modifica voce diario pronta."
    }

    func cancelEditingEntry() {
        // Also used by privacy invalidation: never gate this clear on isWorking.
        editingEntryDraftID = UUID()
        editingEntryRequiresReconciliation = false
        editingEntryRemoteReview = nil
        editingEntryId = nil
        editingEntryVersion = nil
        editingEntryLockedFields = []
        editEntryTitle = ""
        editEntryType = nil
        editEntryEditorDocument = ClinicalRichTextEditorDocument()
        editEntryAttachmentIds = []
        editingEntryOriginalContent = nil
        editingEntryOriginalAttachmentIds = nil
    }

    func insertNewEntrySOAPTemplate() {
        guard !isWorking else { return }
        // Passes the template through the transcoder too (D11): parse it into
        // the same editor model as any other content, rather than assigning raw
        // HTML into what used to be a plain-text field.
        newEntryEditorDocument = ClinicalRichTextEditorDocument.load(html: ClinicalSOAPTemplate.html)
        statusMessage = "Template S/O/A/P inserito."
    }

    // MARK: - S7 (Wave 5): attachment references in entry, visit-draft flow

    /// D4/D7-bis: the reference picker only lists attachments the patient
    /// actually has loaded (model.attachments, S6). Toggling here never talks
    /// to the network; ownership is (re-)validated right before sealing in
    /// createEntryForSelectedPatient/updateEditingEntry.
    func toggleNewEntryAttachmentReference(_ attachmentId: String) {
        if newEntryAttachmentIds.contains(attachmentId) {
            newEntryAttachmentIds.remove(attachmentId)
        } else {
            newEntryAttachmentIds.insert(attachmentId)
        }
    }

    func toggleEditEntryAttachmentReference(_ attachmentId: String) {
        if editEntryAttachmentIds.contains(attachmentId) {
            editEntryAttachmentIds.remove(attachmentId)
        } else {
            editEntryAttachmentIds.insert(attachmentId)
        }
    }

    /// Resolves an entry's referenced attachment ids (decrypted, D4) against
    /// the currently loaded patient attachment list (S6) for display: decrypted
    /// name + type, the same pairing the web timeline-entry-card shows. An id
    /// that does not resolve (attachments not loaded yet this session, or the
    /// attachment was removed) is silently omitted rather than shown as a raw
    /// id or a fabricated placeholder.
    func referencedAttachments(for entry: HomeBaseEntrySummary) -> [HomeBaseAttachmentSummary] {
        let ids = HomeBaseEntryAttachmentReferencesCodec.decode(entry.attachments)
        guard !ids.isEmpty, attachmentsPatientId == entry.patientId else { return [] }
        let byId = Dictionary(uniqueKeysWithValues: attachments.map { ($0.id, $0) })
        return ids.compactMap { byId[$0] }
    }

    /// D5/ADR 0076 Classe E: transcript char limit mirrors the web route's own
    /// limit (lib/visit-draft-service.ts MAX_VISIT_DRAFT_TRANSCRIPT_CHARS) so the
    /// operator gets the same honest ceiling before sending, not just a 413
    /// after the fact.
    static let maxVisitDraftTranscriptChars = 12_000
    static let maxVisitDraftTranscriptUTF8Bytes = 256 * 1_024

    private enum VisitDraftRefusal: String, Error {
        case manual = "Controlla la trascrizione e compila la voce a mano."
        case divided = "Il testo è già diviso in sezioni. Riportalo nella voce a mano."
    }

    var canComputeVisitDraft: Bool {
        selectedPatient != nil
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !newEntryVisitTranscript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && newEntryVisitTranscript.count <= Self.maxVisitDraftTranscriptChars
            && newEntryVisitTranscript.utf8.count <= Self.maxVisitDraftTranscriptUTF8Bytes
            && !isWorking
    }

    /// Compute-only (Classe E): no persistence, no patientId sent (the web
    /// route ignores it too, D5), nothing writes here. Every fresh computation
    /// resets the mandatory review flag so a stale review can never authorize
    /// a different draft's insertion.
    func computeVisitDraftForNewEntry() async {
        guard canComputeVisitDraft else { return }
        guard let patientId = selectedPatient?.id, let sessionCookie, let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        let transcriptSnapshot = newEntryVisitTranscript
        let transcriptMutationReference = newEntryVisitTranscriptMutationReference
        let transcriptDigest = Self.visitDraftTranscriptDigest(transcriptSnapshot)
        let draftId = newEntryDraftId
        discardVisitDraft()
        await runTask {
            let isCurrent = {
                self.selectedPatient?.id == patientId && self.newEntryDraftId == draftId
                    && self.newEntryVisitTranscriptMutationReference == transcriptMutationReference
                    && self.newEntryVisitTranscript == transcriptSnapshot
                    && Self.visitDraftTranscriptDigest(self.newEntryVisitTranscript) == transcriptDigest
            }
            do {
                let response = try await self.makeClient().computeVisitDraft(
                    input: HomeBaseVisitDraftInput(transcript: transcriptSnapshot.trimmingCharacters(in: .whitespacesAndNewlines)),
                    credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: self.ambulatoryId.trimmedOrNil)
                guard isCurrent() else { return }
                self.newEntryVisitDraftResponse = response
            } catch where !isCurrent() {
                if case HomeBaseClientError.httpStatus(let code, _) = error, code == 401 || code == 403 { throw error }
                return
            } catch HomeBaseClientError.httpStatus(400, "Manual review required") {
                throw VisitDraftRefusal.manual
            } catch HomeBaseClientError.httpStatus(400, "Draft already divided") {
                throw VisitDraftRefusal.divided
            }
            self.newEntryVisitDraftPatientId = patientId
            self.newEntryVisitDraftMutationReference = transcriptMutationReference
            self.newEntryVisitDraftTranscriptDigest = transcriptDigest
            self.newEntryVisitDraftReviewed = false
            self.statusMessage = "Bozza visita elaborata: rivedi il contenuto prima di inserirlo nella voce."
        }
    }

    func discardVisitDraft() {
        newEntryVisitDraftResponse = nil
        newEntryVisitDraftPatientId = nil
        newEntryVisitDraftMutationReference = nil
        newEntryVisitDraftTranscriptDigest = nil
        newEntryVisitDraftReviewed = false
    }

    var canInsertVisitDraftIntoNewEntry: Bool {
        !isWorking && newEntryVisitDraftResponse != nil
            && newEntryVisitDraftReviewed
            && newEntryVisitDraftPatientId == selectedPatient?.id
            && newEntryVisitDraftMutationReference == newEntryVisitTranscriptMutationReference
            && newEntryVisitDraftTranscriptDigest == Self.visitDraftTranscriptDigest(newEntryVisitTranscript)
    }

    /// ADR 0073 form_prefill_only: without the explicit review checkbox this is
    /// a no-op, exactly like the web ("senza spunta niente inserimento"). Only
    /// the S/O/A/P section LINES are turned into paragraphs (via the
    /// transcoder, so any HTML-looking text in the transcript is escaped, never
    /// interpreted); medication candidates and safety stay display-only in the
    /// review UI. This only edits the in-memory editor document: saving still
    /// requires the operator to separately tap "Salva voce".
    func insertVisitDraftIntoNewEntry() {
        guard canInsertVisitDraftIntoNewEntry, let draft = newEntryVisitDraftResponse else { return }
        let draftBlocks = ClinicalRichTextEditorDocument.blocksFromVisitDraftSections(draft.sections)
        guard !draftBlocks.isEmpty else {
            errorMessage = "La bozza non contiene righe da inserire."
            return
        }
        newEntryEditorDocument.blocks.append(contentsOf: draftBlocks)
        newEntryVisitTranscript = ""
        discardVisitDraft()
        statusMessage = "Bozza inserita nella voce: rivedi il contenuto prima di salvare."
    }

    private static func visitDraftTranscriptDigest(_ transcript: String) -> Data {
        Data(SHA256.hash(data: Data(transcript.utf8)))
    }

    // opening controls must not depend on the still-empty draft.
    var canStartCreatingPatient: Bool {
        !isWorking
        && connectionState != .cached && connectionState != .pairedOfflineDegraded
        && permitsCapability(NetworkCapabilityKey.writePatientLifecycle)
    }

    var canStartPatientCSVImport: Bool {
        canStartCreatingPatient && connectionState == .pairedOnline
            && masterKey != nil && ambulatoryId.trimmedOrNil != nil
    }

    func preparePatientCSVImport() {
        guard canStartPatientCSVImport, patientCSVImport == nil,
              let cookie = sessionCookie, let credentials = pairedCredentials,
              let scope = ambulatoryId.trimmedOrNil else { return }
        let login = loginGeneration
        let workspace = workspaceGeneration
        let server = serverURL
        let pin = tlsPin
        let selection = selectedPatientID
        let current = { [weak self] in
            guard let self else { return false }
            return !Task.isCancelled && self.loginGeneration == login && self.workspaceGeneration == workspace
                && self.sessionCookie == cookie && self.pairedCredentials == credentials
                && self.ambulatoryId.trimmedOrNil == scope && self.serverURL == server && self.tlsPin == pin
                && self.selectedPatientID == selection && self.connectionState == .pairedOnline
                && self.masterKey != nil && self.permitsCapability(NetworkCapabilityKey.writePatientLifecycle)
        }
        let client: any HomeBasePatientsDataSource = dataSourceFactory?(self)
            ?? HomeBasePatientsClient(configuration: HomeBaseConnectionConfiguration(serverURLString: server, tlsPin: pin))
        let name = availableAmbulatories.first(where: { $0.id == scope })?.name ?? scope
        patientCSVImport = PatientCSVImportModel(destination: name, isCurrent: current, read: {
            guard current() else { throw CancellationError() }
            return try await client.fetchPatients(credentials: credentials, sessionCookie: cookie,
                ambulatoryId: scope, includeDeleted: true)
        }, create: { [weak self] row, id in
            guard let self, current(), row.eligible, row.cells.count == 6, let code = row.taxCode else { throw CancellationError() }
            let payload = HomeBasePatientCreatePayload(id: id, ambulatoryId: scope,
                firstName: row.cells[0], lastName: row.cells[1], taxCode: code,
                birthDate: row.cells[3].isEmpty ? nil : PatientCSV.birthDate(row.cells[3]),
                address: try self.sealField(row.cells[4].isEmpty ? nil : row.cells[4]),
                phone: try self.sealField(row.cells[5].isEmpty ? nil : row.cells[5]))
            guard current() else { throw CancellationError() }
            return try await client.createPatient(payload: payload, credentials: credentials,
                sessionCookie: cookie, ambulatoryId: scope)
        }, didFinish: { [weak self] in
            guard let self, current() else { return }
            do {
                let patients = try await client.fetchPatients(credentials: credentials, sessionCookie: cookie,
                    ambulatoryId: scope, includeDiagnoses: true)
                guard current() else { return }
                self.patients = patients.map { PatientFieldCrypto.decryptSummary($0, masterKey: self.masterKey) }
            } catch {
                guard current() else { return }
                self.invalidateCacheAfterReadFailure(error)
                self.applyPatientLoadFailure(error)
            }
        })
    }

    func resetPatientCSVImport() {
        guard patientCSVImport?.busy != true, patientCSVImport?.hasUncertainResult != true else { return }
        patientCSVImport = nil
        preparePatientCSVImport()
    }

    var canCreatePatient: Bool {
        canStartCreatingPatient
        && !newPatientFirstName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        && !newPatientLastName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        && newPatientIdentityError == nil
    }

    static let birthDateNotChosen = "Scegli la data di nascita nel calendario."

    var newPatientBirthPrecision: String {
        newPatientHasEstimatedBirthYear ? "estimated" : newPatientHasBirthDate ? "exact" : "unknown"
    }

    var newPatientIdentityError: String? {
        if newPatientBirthPrecision == "exact" && !newPatientBirthDateChosen { return Self.birthDateNotChosen }
        return PatientIdentityForm.identifierError(type: newPatientIdentifierType, value: newPatientTaxCode)
            ?? PatientIdentityForm.birthError(type: newPatientIdentifierType, precision: newPatientBirthPrecision,
                date: newPatientHasBirthDate ? newPatientBirthDate : nil, year: newPatientBirthYear)
    }

    var editPatientBirthPrecision: String {
        editPatientHasEstimatedBirthYear ? "estimated" : editPatientBirthDate != nil ? "exact" : "unknown"
    }

    private var patientIdentifierChanged: Bool {
        guard let baseline = editingPatientBaseline else { return false }
        return editPatientIdentifierType != baseline.identifierType || editPatientTaxCode != baseline.taxCode
    }

    private var patientBirthChanged: Bool {
        guard let baseline = editingPatientBaseline else { return false }
        return editPatientBirthPrecision != baseline.birthDatePrecision
            || (editPatientBirthPrecision == "estimated" && editPatientBirthYear != (baseline.birthYear.map(String.init) ?? ""))
            || (editPatientBirthPrecision == "exact" && { if case .omit = patientBirthDatePatch { return false }; return true }())
    }

    var editPatientIdentityError: String? {
        if patientIdentifierChanged,
           let error = PatientIdentityForm.identifierError(type: editPatientIdentifierType, value: editPatientTaxCode) { return error }
        guard patientBirthChanged || patientIdentifierChanged else { return nil }
        if editPatientBirthPrecision == "exact" && !editPatientBirthDateChosen { return Self.birthDateNotChosen }
        return PatientIdentityForm.birthError(type: editPatientIdentifierType, precision: editPatientBirthPrecision,
            date: editPatientBirthDate, year: editPatientBirthYear)
    }

    /* lifecycle and exact manual draft of this create flow only. */
    private var patientCreateGeneration = UUID()

    private struct PatientCreateDraft: Equatable {
        let firstName: String
        let lastName: String
        let taxCode: String
        let identifierType: String
        let birthDatePrecision: String
        let birthYear: String
        let hasBirthDate: Bool
        let birthDate: Date
        let address: String
        let phone: String
        let caregiver: String
    }

    private var patientCreateDraft: PatientCreateDraft {
        PatientCreateDraft(firstName: newPatientFirstName, lastName: newPatientLastName,
            taxCode: newPatientTaxCode, identifierType: newPatientIdentifierType,
            birthDatePrecision: newPatientBirthPrecision, birthYear: newPatientBirthYear, hasBirthDate: newPatientHasBirthDate,
            birthDate: newPatientBirthDate, address: newPatientAddress,
            phone: newPatientPhone, caregiver: newPatientCaregiver)
    }

    func startCreatingPatient() {
        patientCreateGeneration = UUID()
        errorMessage = nil
        newPatientFirstName = ""
        newPatientLastName = ""
        newPatientTaxCode = ""
        newPatientIdentifierType = "cf"
        newPatientHasEstimatedBirthYear = false
        newPatientBirthYear = ""
        newPatientHasBirthDate = false
        newPatientBirthDate = Date()
        newPatientBirthDateChosen = false
        newPatientAddress = ""
        newPatientPhone = ""
        newPatientCaregiver = ""
        isCreatingPatient = true
        statusMessage = "Nuovo paziente pronto."
    }

    func cancelCreatingPatient() {
        patientCreateGeneration = UUID()
        isCreatingPatient = false
    }

    func createPatient() async {
        guard canCreatePatient else { return }
        guard let sessionCookie, let credentials = pairedCredentials else {
            errorMessage = "Apri prima una sessione paired online."
            return
        }
        // Refuse to create without the key: the sensitive fields are sealed here
        // before the payload leaves the model, so both the wire boundary (which
        // rejects plaintext with 400) and the local store (sealOrPassthrough,
        // never double-encrypts) receive ENC: values.
        guard masterKey != nil else {
            errorMessage = "Cifratura non disponibile: accedi di nuovo prima di creare la cartella."
            return
        }
        let draft = patientCreateDraft
        let createGeneration = patientCreateGeneration
        var formWasPresented = isCreatingPatient
        let scope = ambulatoryId.trimmedOrNil
        let client = makeClient()
        var validateCurrent: () throws -> Void = { throw CancellationError() }
        await runTask({
            // Capture after runTask advances the exclusive-operation epoch.
            let login = self.loginGeneration
            let workspace = self.workspaceGeneration
            let server = self.serverURL
            let pin = self.tlsPin
            validateCurrent = {
                guard !Task.isCancelled, self.loginGeneration == login,
                      self.workspaceGeneration == workspace,
                      self.patientCreateGeneration == createGeneration,
                      self.isCreatingPatient == formWasPresented,
                      self.sessionCookie == sessionCookie, self.pairedCredentials == credentials,
                      self.ambulatoryId.trimmedOrNil == scope,
                      self.serverURL == server, self.tlsPin == pin,
                      self.connectionState == .pairedOnline else { throw CancellationError() }
            }
            try validateCurrent()
            let payload = HomeBasePatientCreatePayload(
                firstName: draft.firstName.trimmingCharacters(in: .whitespacesAndNewlines),
                lastName: draft.lastName.trimmingCharacters(in: .whitespacesAndNewlines),
                taxCode: PatientIdentityForm.normalized(draft.taxCode, type: draft.identifierType),
                identifierType: draft.identifierType, birthDatePrecision: draft.birthDatePrecision,
                birthYear: draft.birthDatePrecision == "estimated" ? Int(draft.birthYear) : nil,
                birthDate: draft.birthDatePrecision == "exact" ? Self.patientBirthDateCalendar.startOfDay(for: draft.birthDate) : nil,
                address: try self.sealField(draft.address.trimmedOrNil),
                phone: try self.sealField(draft.phone.trimmedOrNil),
                caregiver: try self.sealField(draft.caregiver.trimmedOrNil)
            )
            let created = try await client.createPatient(
                payload: payload, credentials: credentials, sessionCookie: sessionCookie,
                ambulatoryId: scope)
            try validateCurrent()
            let patients: [HomeBasePatientSummary]
            do {
                patients = try await client.fetchPatients(
                    credentials: credentials, sessionCookie: sessionCookie,
                    ambulatoryId: scope, includeDiagnoses: true)
            } catch {
                try validateCurrent()
                // The POST succeeded: preserve the existing close-on-refresh-failure
                // behavior, unless the operator has since changed the manual draft.
                if self.patientCreateDraft == draft {
                    self.isCreatingPatient = false
                    formWasPresented = false // This operation owns the close; retain its failure report.
                }
                throw error
            }
            try validateCurrent()
            self.patients = patients.map { PatientFieldCrypto.decryptSummary($0, masterKey: self.masterKey) }
            let draftUnchanged = self.patientCreateDraft == draft
            if draftUnchanged { self.cancelCreatingPatient() }
            self.statusMessage = "Paziente creato sul computer (id \(created.id))."
                + (draftUnchanged ? "" : " Le modifiche successive nel modulo non sono state salvate.")
        }, canApplyFailure: { (try? validateCurrent()) != nil })
    }

    // A4: edit patient anagrafica.
    func startEditingPatient() {
        guard let patient = selectedPatient else { return }
        cancelPatientArchive()
        patientEditGeneration = UUID()
        let type = patient.identifierType ?? PatientIdentityForm.inferredType(patient.taxCode)
        let precision = patient.birthDatePrecision == "estimated" ? "estimated"
            : patient.birthDate != nil ? "exact" : patient.birthYear != nil ? "estimated" : "unknown"
        editingPatientBaseline = (patient.id, patient.version, patient.birthDate, type, patient.taxCode, precision, patient.birthYear)
        editPatientIdentifierType = type
        editPatientHasEstimatedBirthYear = precision == "estimated"
        editPatientBirthYear = patient.birthYear.map(String.init) ?? ""
        editPatientBirthDate = patient.birthDate
        editPatientBirthDateChosen = true
        editPatientFirstName = patient.firstName
        editPatientLastName = patient.lastName
        editPatientTaxCode = patient.taxCode
        editPatientAddress = patient.address ?? ""
        editPatientPhone = patient.phone ?? ""
        editPatientCaregiver = patient.caregiver ?? ""
        editPatientNotes = patient.notes ?? ""
        editPatientIsArchived = patient.isArchived ?? false
        preparePatientArchiveFields(patient)
        editPatientIsAdi = patient.isAdi ?? false
        editPatientDiagnoses = DiagnosesCodec.decode(patient.diagnoses)
        editPatientExemptions = ExemptionCodesCodec.decode(patient.exemptions)
        newExemptionCode = ""
        resetExemptionCatalogSearch(clearAvailability: false)
        newDiagnosisCode = ""
        newDiagnosisDescription = ""
        isEditingPatient = true
        statusMessage = "Modifica anagrafica pronta."
    }

    func isPatientFieldLocked(_ field: EncryptedPatientField) -> Bool {
        lockedPatientFields.contains(field)
    }

    func canEditPatientField(_ field: EncryptedPatientField) -> Bool {
        guard !isPatientFieldLocked(field) else { return false }
        switch field {
        case .diagnoses: return !PatientStructuredFields.diagnoses(selectedPatient?.diagnoses).isUnreadable
        case .exemptions: return !PatientStructuredFields.exemptions(selectedPatient?.exemptions).isUnreadable
        default: return true
        }
    }

    func addDiagnosis() {
        addDiagnosis(code: newDiagnosisCode, description: newDiagnosisDescription, system: nil)
        newDiagnosisCode = ""
        newDiagnosisDescription = ""
    }

    func addExemption() {
        let code = ExemptionCodesCodec.normalizedCode(newExemptionCode)
        guard !code.isEmpty, !editPatientExemptions.contains(code) else { return }
        editPatientExemptions.append(code)
        newExemptionCode = ""
        resetExemptionCatalogSearch(clearAvailability: false)
    }

    func scheduleExemptionCatalogSearch() {
        exemptionCatalogTask?.cancel()
        guard isExemptionCatalogAvailable else {
            exemptionCatalogResults = []
            isSearchingExemptionCatalog = false
            return
        }
        let query = newExemptionCode.trimmingCharacters(in: .whitespacesAndNewlines)
        guard query.count >= Self.catalogMinimumQueryLength else {
            exemptionCatalogResults = []
            isSearchingExemptionCatalog = false
            return
        }
        exemptionCatalogTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: Self.catalogSearchDebounceNanoseconds)
            guard !Task.isCancelled else { return }
            await self?.performExemptionCatalogSearch(query: query)
        }
    }

    func selectExemptionCatalogResult(_ exemption: HomeBaseExemptionSummary) {
        editPatientExemptions = CatalogSelection.adding(exemption, to: editPatientExemptions)
        newExemptionCode = ""
        resetExemptionCatalogSearch(clearAvailability: false)
    }

    func removeExemption(_ code: String) {
        editPatientExemptions.removeAll { $0 == code }
    }

    /// A14: add a (possibly ICD-coded) diagnosis. system carries the coding system
    /// for ICD-picked entries (e.g. "ICD-10"), nil for free-text. date == nil so
    /// encode stamps it with "now" while existing diagnoses keep their date.
    func addDiagnosis(code: String, description: String, system: String?) {
        let code = code.trimmingCharacters(in: .whitespacesAndNewlines)
        let description = description.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !code.isEmpty || !description.isEmpty else { return }
        editPatientDiagnoses.append(ClinicalDiagnosis(code: code, description: description, system: system, date: nil))
    }

    func removeDiagnosis(at offsets: IndexSet) {
        editPatientDiagnoses.remove(atOffsets: offsets)
    }

    func cancelEditingPatient() {
        isEditingPatient = false
        patientEditGeneration = UUID()
        editingPatientBaseline = nil
        editPatientBirthDate = nil
        cancelPatientArchive()
        resetExemptionCatalogSearch(clearAvailability: false)
    }

    func setPatientBirthDatePresent(_ present: Bool) {
        editPatientBirthDate = present
            ? (editingPatientBaseline?.birthDate ?? Self.patientBirthDateCalendar.startOfDay(for: Date()))
            : nil
        editPatientBirthDateChosen = !present || editingPatientBaseline?.birthDate != nil
    }

    private var patientBirthDatePatch: PatchValue<Date> {
        let original = editingPatientBaseline?.birthDate
        guard let edited = editPatientBirthDate else { return original == nil ? .omit : .null }
        let calendar = Self.patientBirthDateCalendar
        if let original, calendar.isDate(original, inSameDayAs: edited) { return .omit }
        return .value(calendar.startOfDay(for: edited))
    }

    func savePatient() async {
        /* hold the editor's CAS version and reject stale completion. */
        guard let current = selectedPatient, let baseline = editingPatientBaseline,
              baseline.id == current.id, isEditingPatient, !isWorking else { return }
        if let validation = editPatientIdentityError ?? patientArchiveValidationMessage(isArchived: editPatientIsArchived) {
            errorMessage = validation
            return
        }

        #if DEBUG
        if Self.isUITestSeeded {
            setSelectedPatient(editedPatientDetail(from: current)) // refresh the fixture's editable-field baseline too.
            cancelEditingPatient()
            statusMessage = "Anagrafica aggiornata."
            return
        }
        #endif

        guard let sessionCookie, let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        // Encrypted clinical fields are sealed on-device before they leave: the
        // home-base only ever stores ciphertext (zero-knowledge), like the web.
        // Without the key we refuse the write rather than persist plaintext.
        guard let masterKey else {
            errorMessage = "Cifratura non disponibile: riaccedi con il PIN operatore prima di salvare."
            return
        }
        let archivePatch: (reason: PatchValue<String>, note: PatchValue<String>)
        do { archivePatch = try patientArchivePatch(isArchived: editPatientIsArchived) }
        catch { errorMessage = error.localizedDescription; return }
        let payload = HomeBasePatientUpdatePayload(
            version: baseline.version,
            firstName: editPatientFirstName.trimmingCharacters(in: .whitespacesAndNewlines),
            lastName: editPatientLastName.trimmingCharacters(in: .whitespacesAndNewlines),
            taxCode: patientIdentifierChanged ? PatientIdentityForm.normalized(editPatientTaxCode, type: editPatientIdentifierType) : nil,
            identifierType: patientIdentifierChanged ? editPatientIdentifierType : nil,
            birthDatePrecision: patientBirthChanged ? editPatientBirthPrecision : nil,
            birthYear: patientBirthChanged ? (editPatientBirthPrecision == "estimated" ? .value(Int(editPatientBirthYear)!) : .null) : .omit,
            isAdi: editPatientIsAdi,
            isArchived: patientArchiveBaseline?.isArchived == editPatientIsArchived ? nil : editPatientIsArchived,
            address: encryptedPatientPatchValue(editPatientAddress.trimmedOrNil, field: .address, masterKey: masterKey),
            phone: encryptedPatientPatchValue(editPatientPhone.trimmedOrNil, field: .phone, masterKey: masterKey),
            caregiver: encryptedPatientPatchValue(editPatientCaregiver.trimmedOrNil, field: .caregiver, masterKey: masterKey),
            notes: encryptedPatientPatchValue(editPatientNotes.trimmedOrNil, field: .notes, masterKey: masterKey),
            diagnoses: editPatientDiagnoses == DiagnosesCodec.decode(current.diagnoses) ? .omit : encryptedPatientPatchValue(
                DiagnosesCodec.encode(editPatientDiagnoses, defaultDate: Self.nowISODate()),
                field: .diagnoses, masterKey: masterKey, structured: true),
            exemptions: encryptedPatientPatchValue(
                ExemptionCodesCodec.encode(editPatientExemptions),
                field: .exemptions, masterKey: masterKey, structured: true),
            birthDate: patientBirthChanged && editPatientBirthPrecision != "exact" ? .null : patientBirthDatePatch,
            archiveReason: archivePatch.reason,
            archiveNote: archivePatch.note
        )
        let patientId = current.id
        let editGeneration = patientEditGeneration
        let scope = ambulatoryId.trimmedOrNil
        let client = makeClient()
        var validateCurrent: () throws -> Void = { throw CancellationError() }
        await runTask({
            let validate = self.patientReadValidator(patientId: patientId, credentials: credentials,
                sessionCookie: sessionCookie, ambulatoryId: scope)
            validateCurrent = {
                try validate()
                guard self.patientEditGeneration == editGeneration else { throw CancellationError() }
            }
            try validateCurrent()
            let acknowledgement = try await client.updatePatient(
                patientId: patientId,
                payload: payload,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: scope
            )
            try validateCurrent()
            guard acknowledgement.success else { throw HomeBaseClientError.contract }
            let fetchedDetail = try await client.fetchPatient(
                id: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: scope
            )
            try validateCurrent()
            self.setSelectedPatient(fetchedDetail)
            self.cancelEditingPatient()
            self.statusMessage = "Anagrafica aggiornata sul computer."
        }, canApplyFailure: { (try? validateCurrent()) != nil })
    }

    var isFieldCryptoUnlocked: Bool {
        masterKey != nil
    }

    var canArchivePatient: Bool {
        guard let patient = selectedPatient else { return false }
        return patient.deletedAt == nil
            && patient.isArchived != true
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !isWorking
            && !isEditingPatient // finish the existing profile draft first.
            && permitsCapability(NetworkCapabilityKey.writePatientProfile)
    }

    var canUnarchivePatient: Bool {
        guard let patient = selectedPatient else { return false }
        return patient.deletedAt == nil
            && patient.isArchived == true
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !isWorking
            && !isEditingPatient
            && permitsCapability(NetworkCapabilityKey.writePatientProfile)
    }

    var canSoftDeletePatient: Bool {
        guard let patient = selectedPatient else { return false }
        return patient.deletedAt == nil
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !isWorking
            && permitsCapability(NetworkCapabilityKey.writePatientLifecycle)
    }

    func canRestorePatient(_ patient: HomeBasePatientSummary) -> Bool {
        patient.deletedAt != nil
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !isWorking
    }

    @discardableResult
    func setSelectedPatientArchived(_ isArchived: Bool) async -> Bool {
        guard let current = selectedPatient, let baseline = patientArchiveBaseline,
              isEditingPatientArchive, baseline.id == current.id else { return false }
        guard (isArchived && canArchivePatient) || (!isArchived && canUnarchivePatient) else { return false }
        if let validation = patientArchiveValidationMessage(isArchived: isArchived) {
            errorMessage = validation
            return false
        }
        guard let sessionCookie, let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return false
        }
        let patch: (reason: PatchValue<String>, note: PatchValue<String>)
        do { patch = try patientArchivePatch(isArchived: isArchived) }
        catch { errorMessage = error.localizedDescription; return false }
        let payload = HomeBasePatientUpdatePayload(version: baseline.version, isArchived: isArchived,
            archiveReason: patch.reason, archiveNote: patch.note)
        let generation = patientArchiveGeneration
        let scope = ambulatoryId.trimmedOrNil
        let client = makeClient()
        var completed = false
        var validateCurrent: () throws -> Void = { throw CancellationError() }
        await runTask({
            let validate = self.patientReadValidator(patientId: current.id, credentials: credentials,
                sessionCookie: sessionCookie, ambulatoryId: scope)
            validateCurrent = {
                try validate()
                guard self.patientArchiveGeneration == generation else { throw CancellationError() }
            }
            try validateCurrent()
            let acknowledgement = try await client.updatePatient(
                patientId: current.id,
                payload: payload,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: scope
            )
            try validateCurrent()
            guard acknowledgement.success else { throw HomeBaseClientError.contract }
            let fetchedDetail = try await client.fetchPatient(
                id: current.id,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: scope
            )
            try validateCurrent()
            let fetchedPatients = try await client.fetchPatients(
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: scope,
                includeDiagnoses: true
            )
            try validateCurrent()
            self.setSelectedPatient(fetchedDetail)
            self.patients = fetchedPatients.map { PatientFieldCrypto.decryptSummary($0, masterKey: self.masterKey) }
            self.statusMessage = isArchived
                ? "Paziente archiviato sul computer."
                : "Paziente riattivato sul computer."
            completed = true
            self.cancelPatientArchive()
        }, canApplyFailure: { (try? validateCurrent()) != nil })
        return completed
    }

    func startPatientArchive() {
        guard let patient = selectedPatient, !isEditingPatient, !isWorking else { return }
        // Reappearance (including rotation) must not replace an open draft.
        guard !isEditingPatientArchive || patientArchiveBaseline?.id != patient.id else { return }
        preparePatientArchiveFields(patient)
        isEditingPatientArchive = true
    }

    func cancelPatientArchive() {
        patientArchiveGeneration = UUID()
        isEditingPatientArchive = false
        patientArchiveBaseline = nil
        editPatientArchiveReason = ""
        editPatientArchiveNote = ""
    }

    private func preparePatientArchiveFields(_ patient: HomeBasePatientDetail) {
        patientArchiveGeneration = UUID()
        let reason = editablePatientFields[.archiveReason]
            ?? PatientFieldCrypto.resolveStringField(patient.archiveReason, masterKey: masterKey)
        let note = editablePatientFields[.archiveNote]
            ?? PatientFieldCrypto.resolveStringField(patient.archiveNote, masterKey: masterKey)
        patientArchiveBaseline = PatientArchiveBaseline(id: patient.id, version: patient.version,
            isArchived: patient.isArchived == true, reason: reason, note: note)
        editPatientArchiveReason = Self.archiveFieldText(reason)
        editPatientArchiveNote = Self.archiveFieldText(note)
    }

    private static func archiveFieldText(_ field: PatientFieldCrypto.EditableField) -> String {
        if case .plaintext(let text) = field { return text }
        return ""
    }

    func patientArchiveValidationMessage(isArchived: Bool) -> String? {
        guard let baseline = patientArchiveBaseline, baseline.id == selectedPatient?.id else {
            return "Riapri il modulo del paziente prima di salvare."
        }
        guard isArchived else { return nil }
        let unchanged = editPatientArchiveReason == Self.archiveFieldText(baseline.reason)
            && editPatientArchiveNote == Self.archiveFieldText(baseline.note)
        // A DOB/contact edit must preserve historical, absent or unreadable
        // archive provenance. Validation applies to a new/changed archive draft.
        if baseline.isArchived && unchanged { return nil }
        guard !baseline.reason.isLocked, !baseline.note.isLocked else {
            return "I dati di archiviazione protetti non possono essere modificati."
        }
        guard let reason = PatientArchiveReason(rawValue: editPatientArchiveReason) else {
            return "Scegli il motivo dell’archiviazione."
        }
        if reason == .other && editPatientArchiveNote.trimmedOrNil == nil {
            return "Descrivi il motivo dell’archiviazione."
        }
        return nil
    }

    private func patientArchivePatch(isArchived: Bool) throws -> (reason: PatchValue<String>, note: PatchValue<String>) {
        guard let baseline = patientArchiveBaseline else { throw HomeBaseClientError.contract }
        guard isArchived else { return baseline.isArchived ? (.null, .null) : (.omit, .omit) }
        func sealChanged(_ text: String, original: PatientFieldCrypto.EditableField) throws -> PatchValue<String> {
            if original.isLocked || text == Self.archiveFieldText(original) { return .omit }
            guard let value = text.trimmedOrNil else { return .null }
            guard let sealed = try sealField(value) else { throw PairedCryptoError.sealFailed }
            return .value(sealed)
        }
        return (try sealChanged(editPatientArchiveReason, original: baseline.reason),
                try sealChanged(editPatientArchiveNote, original: baseline.note))
    }

    func softDeleteSelectedPatient(reason: String?) async {
        guard let patient = selectedPatient, canSoftDeletePatient else { return }
        guard let sessionCookie, let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        let trimmedReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines).trimmedOrNil
        if trimmedReason != nil && masterKey == nil {
            errorMessage = "Cifratura non disponibile: riaccedi con il PIN operatore oppure lascia vuota la motivazione."
            return
        }
        await runTask {
            let sealedReason = trimmedReason == nil ? nil : try self.sealField(trimmedReason)
            let acknowledgement = try await self.makeClient().softDeletePatient(
                id: patient.id,
                version: patient.version,
                sealedReason: sealedReason,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.selectedPatient = nil
            self.entries = []
            self.entriesPatientId = nil
            self.therapies = []
            self.checkups = []
            self.observations = []
            self.patientReportURL = nil
            self.patients = try await self.makeClient().fetchPatients(
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil,
                includeDeleted: true
            )
            .map { PatientFieldCrypto.decryptSummary($0, masterKey: self.masterKey) }
            self.statusMessage = "Paziente spostato nel cestino (versione \(acknowledgement.version ?? patient.version + 1))."
        }
    }

    func restorePatient(_ patient: HomeBasePatientSummary) async {
        guard canRestorePatient(patient) else { return }
        guard let sessionCookie, let credentials = pairedCredentials else {
            errorMessage = "Apri prima una sessione paired online."
            return
        }
        await runTask {
            _ = try await self.makeClient().restorePatient(
                id: patient.id,
                version: patient.version,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.patients = try await self.makeClient().fetchPatients(
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil,
                includeDeleted: true
            )
            .map { PatientFieldCrypto.decryptSummary($0, masterKey: self.masterKey) }
            self.statusMessage = "Paziente ripristinato dal computer."
        }
    }

    /// Seal an encrypted string field for write: empty clears (null); otherwise
    /// JSON-encode (matching JSON.stringify) and encrypt to ENC:. The caller holds
    /// the key, so this never emits plaintext for an encrypted field (.omit on a
    /// crypto failure leaves the stored value untouched rather than clobbering it).
    private func encryptedPatientPatchValue(
        _ text: String?, field: EncryptedPatientField, masterKey: SymmetricKey, structured: Bool = false
    ) -> PatchValue<String> {
        // A valid key does not prove that this client understands the schema.
        // Keep unknown structured content on the host during unrelated edits.
        guard canEditPatientField(field) else { return .omit }
        return PatientFieldCrypto.encryptedPatchValue(
            text, original: editablePatientFields[field] ?? .absent,
            masterKey: masterKey, structured: structured)
    }

    /// Seal one encrypted clinical sub-resource field for write. Throws if the
    /// operator key is unavailable (refuse the write) or sealing fails, so plaintext
    /// is never persisted into an encrypted column. nil passes through (field
    /// absent/cleared). Called from inside the throwing runTask write closures.
    private func sealEditedField(_ value: String?, _ field: LockedClinicalFields, lockedIn locked: LockedClinicalFields) throws -> String? {
        locked.contains(field) ? nil : try sealField(value)
    }

    private func sealField(_ value: String?) throws -> String? {
        guard let masterKey else { throw PairedCryptoError.keyUnavailable }
        switch CryptoService.seal(value, masterKey: masterKey) {
        case .sealed(let sealed): return sealed
        case .failed: throw PairedCryptoError.sealFailed
        }
    }

    /// Seal an already-JSON structured field (metadata) for write: encrypt the JSON
    /// directly (it is already JSON.stringify-d), no extra string-quoting.
    private func sealStructuredField(_ json: String?) throws -> String? {
        guard let masterKey else { throw PairedCryptoError.keyUnavailable }
        guard let json else { return nil }
        guard let enc = CryptoService.encryptField(json, masterKey: masterKey) else {
            throw PairedCryptoError.sealFailed
        }
        return enc
    }

    private func setSelectedPatient(_ raw: HomeBasePatientDetail) {
        setSelectedPatient(raw, masterKey: masterKey)
    }

    private func setSelectedPatient(_ raw: HomeBasePatientDetail, masterKey: SymmetricKey?) {
        let fields: [EncryptedPatientField: PatientFieldCrypto.EditableField] = [
            .address: PatientFieldCrypto.resolveStringField(raw.address, masterKey: masterKey),
            .phone: PatientFieldCrypto.resolveStringField(raw.phone, masterKey: masterKey),
            .caregiver: PatientFieldCrypto.resolveStringField(raw.caregiver, masterKey: masterKey),
            .notes: PatientFieldCrypto.resolveStringField(raw.notes, masterKey: masterKey),
            .diagnoses: PatientFieldCrypto.resolveStructuredField(raw.diagnoses, masterKey: masterKey),
            .allergies: PatientFieldCrypto.resolveStructuredField(raw.allergies, masterKey: masterKey),
            .exemptions: PatientFieldCrypto.resolveStructuredField(raw.exemptions, masterKey: masterKey),
            .archiveReason: PatientFieldCrypto.resolveStringField(raw.archiveReason, masterKey: masterKey),
            .archiveNote: PatientFieldCrypto.resolveStringField(raw.archiveNote, masterKey: masterKey),
        ]
        if selectedPatientID != raw.id {
            resetNewPatientClinicalForms()
        }
        selectedPatient = PatientFieldCrypto.decryptDetail(raw, masterKey: masterKey)
        editablePatientFields = fields
        lockedPatientFields = Set(fields.compactMap { $0.value.isLocked ? $0.key : nil })
    }

    static func nowISODate() -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: Date())
    }

    #if DEBUG
    static var isUITestSeeded: Bool {
        AppleFoundationDemoMode.isDemoDataset
            || ProcessInfo.processInfo.environment["MEDIFLOW_APPLE_UITEST_PATIENTS"] == "1"
    }

    private func editedPatientDetail(from current: HomeBasePatientDetail) -> HomeBasePatientDetail {
        let birthDate: Date? // fixture follows the same nullable patch.
        switch editPatientBirthPrecision == "exact" ? patientBirthDatePatch : .null {
        case .omit: birthDate = current.birthDate
        case .null: birthDate = nil
        case .value(let value): birthDate = value
        }
        let allergies: String?
        if case let .locked(ciphertext)? = editablePatientFields[.allergies] {
            allergies = ciphertext
        } else {
            allergies = current.allergies
        }
        return HomeBasePatientDetail(
            id: current.id,
            firstName: editPatientFirstName.trimmingCharacters(in: .whitespacesAndNewlines),
            lastName: editPatientLastName.trimmingCharacters(in: .whitespacesAndNewlines),
            birthDate: birthDate,
            taxCode: patientIdentifierChanged ? PatientIdentityForm.normalized(editPatientTaxCode, type: editPatientIdentifierType) : current.taxCode,
            address: editPatientAddress.trimmedOrNil,
            phone: editPatientPhone.trimmedOrNil,
            caregiver: editPatientCaregiver.trimmedOrNil,
            exemptions: canEditPatientField(.exemptions) ? ExemptionCodesCodec.encode(editPatientExemptions) : current.exemptions,
            diagnoses: canEditPatientField(.diagnoses) && editPatientDiagnoses != DiagnosesCodec.decode(current.diagnoses) ? DiagnosesCodec.encode(editPatientDiagnoses, defaultDate: Self.nowISODate()) : current.diagnoses,
            monitoringProfile: current.monitoringProfile,
            statusReason: current.statusReason,
            notes: editPatientNotes.trimmedOrNil,
            aiSummary: current.aiSummary,
            documentInsights: current.documentInsights,
            isAdi: editPatientIsAdi,
            isArchived: editPatientIsArchived,
            version: current.version + 1,
            ambulatoryId: current.ambulatoryId,
            createdAt: current.createdAt,
            updatedAt: current.updatedAt,
            archiveReason: editPatientIsArchived ? editPatientArchiveReason.trimmedOrNil : nil,
            archiveNote: editPatientIsArchived ? editPatientArchiveNote.trimmedOrNil : nil,
            identifierType: editPatientIdentifierType, birthDatePrecision: editPatientBirthPrecision,
            birthYear: editPatientBirthPrecision == "estimated" ? Int(editPatientBirthYear) : nil,
            allergies: allergies
        )
    }
    #endif

    private struct PairedCreateRetry<Intent: Equatable, Payload> {
        let id = UUID().uuidString
        var attempts: [(intent: Intent, payload: Payload)] = []

        @MainActor mutating func prepare(_ intent: Intent, make: @MainActor () throws -> Payload) rethrows -> Payload {
            if let attempt = attempts.first(where: { $0.intent == intent }) { return attempt.payload }
            let payload = try make()
            attempts.append((intent, payload))
            return payload
        }
    }

    private struct TherapyCreateIntent: Equatable {
        let drugName: String
        let aic: String?
        let atc: String?
        let activePrinciple: String?
        let diagnosisCode: String?
        let diagnosisName: String?
        let dosage: String
        let status: String
        let startDate: Date
        let endDate: Date?
        let motivation: String?
    }

    private struct ObservationCreateFailure: LocalizedError {
        let errorDescription: String?
    }

    enum ObservationDecision {
        case uncertain, conflict, confirmed

        var notice: String {
            switch self {
            case .uncertain: "Un invio precedente non è stato confermato. Se la misura è già in elenco, correggila lì."
            case .conflict: "Un invio precedente non ha aggiunto nulla: la misura potrebbe essere già registrata. Se è in elenco, correggila lì."
            case .confirmed: "La misura inviata prima è già registrata. Per correggerla, modificala nell’elenco."
            }
        }
    }

    private struct ObservationFeedback {
        let outcome: String
        let isFailure: Bool
        let otherError: String?
        let context: ObservationDraftContext?

        var error: String? { otherError.map { outcome + " " + $0 } ?? (isFailure ? outcome : nil) }
    }

    private struct ObservationDraftContext: Equatable {
        let workspace: PatientDataRevisionKey
        let file: URL?
    }

    private struct ObservationDraft {
        let id = UUID()
        var context: ObservationDraftContext?
        var sends: [ObservationSend] = []
        var hasUnreadableSends = false
        var isRestored = false
        var lastSentID: String?
        var reviewedIntent: ObservationCreateIntent?

        var record: ObservationSendRecord {
            ObservationSendRecord(sends: sends.filter(\.isUnresolved), hasUnreadableSends: hasUnreadableSends)
        }

        var restoredDecision: ObservationDecision? {
            guard isRestored else { return nil }
            let outcomes = sends.filter(\.precedesThisForm).map(\.outcome)
            if hasUnreadableSends || outcomes.contains(.uncertain) { return .uncertain }
            return outcomes.contains(.conflict) ? .conflict : nil
        }

        var earlierNotice: String {
            !record.isEmpty ? " Un invio precedente resta senza conferma: controlla l’elenco." : ""
        }

        func isConfirmed(_ intent: ObservationCreateIntent) -> Bool {
            sends.last { $0.intent == intent }?.outcome == .confirmed
        }

        func resendable(_ intent: ObservationCreateIntent) -> ObservationSend? {
            sends.last { $0.intent == intent && $0.canBeResent }
        }

        func decision(for intent: ObservationCreateIntent) -> ObservationDecision? {
            let resent = resendable(intent)?.id
            if let resent, resent == lastSentID { return nil }
            if isConfirmed(intent) { return .confirmed }
            let outcomes = sends.filter { $0.id != resent || $0.precedesThisForm }.map(\.outcome)
            if hasUnreadableSends || outcomes.contains(.uncertain) { return .uncertain }
            if outcomes.contains(.conflict) { return .conflict }
            return outcomes.contains(.confirmed) ? .confirmed : nil
        }

        mutating func record(_ outcome: ObservationSend.Outcome, for id: String) {
            guard let index = sends.firstIndex(where: { $0.id == id }) else { return }
            sends[index].outcome = outcome
        }

        func afterClosingForm(confirming intent: ObservationCreateIntent) -> ObservationDraft {
            let pending = sends.filter { $0.isUnresolved && !$0.precedesThisForm && $0.intent != intent }
            return ObservationDraft(context: context, sends: pending.map(\.fromEarlierForm))
        }
    }

    private var observationDraftContext: ObservationDraftContext? {
        patientDataRevisionKey.map { ObservationDraftContext(workspace: $0, file: observationSendFile) }
    }

    private var observationSendStore: ObservationSendStore {
        ObservationSendStore(directory: patientCacheStorageEnabled ? cacheStore.cacheDirectory
            : FileManager.default.temporaryDirectory.appendingPathComponent("MediFlow", isDirectory: true))
    }

    private var observationSendFile: URL? {
        guard let masterKey, let credentials = pairedCredentials,
              let context = ObservationSendContext(
                configuration: HomeBaseConnectionConfiguration(serverURLString: serverURL, tlsPin: tlsPin),
                credentials: credentials, archiveGeneration: diaryArchiveGeneration, operatorID: operatorIdentity?.userId,
                ambulatoryID: ambulatoryId.trimmedOrNil, patientID: selectedPatient?.id) else { return nil }
        return try? observationSendStore.fileURL(for: context, masterKey: masterKey)
    }

    private func restoreObservationSends() {
        guard selectedPatient != nil, let context = observationDraftContext, observationDraft.context != context else { return }
        guard let file = context.file, let masterKey else {
            observationDraft = ObservationDraft(context: context)
            return
        }
        let stored = observationSendStore.read(at: file, key: masterKey)
        observationDraft = ObservationDraft(context: context, sends: stored.sends.map(\.fromEarlierForm),
                                            hasUnreadableSends: stored.hasUnreadableSends, isRestored: true)
    }

    private func storeObservationSends(of next: ObservationDraft) throws {
        guard let file = next.context?.file, let masterKey else { throw MobileVisitError.storage }
        try observationSendStore.replace(observationDraft.record, with: next.record, at: file, key: masterKey)
    }

    private func recordObservation(_ outcome: ObservationSend.Outcome, for id: String) {
        var next = observationDraft
        next.record(outcome, for: id)
        try? storeObservationSends(of: next)
        observationDraft = next
    }

    var restoredObservationDecision: ObservationDecision? {
        guard observationDraft.context == observationDraftContext else { return nil }
        return observationDraft.restoredDecision
    }

    private func newObservationIntent(patientId: String, scope: String?) -> ObservationCreateIntent {
        ObservationCreateIntent(patientId: patientId, ambulatoryId: scope,
            code: newObservationCode.trimmingCharacters(in: .whitespacesAndNewlines),
            display: newObservationDisplay.trimmingCharacters(in: .whitespacesAndNewlines),
            unitCode: newObservationUnitCode.trimmingCharacters(in: .whitespacesAndNewlines),
            value: newObservationValue.trimmingCharacters(in: .whitespacesAndNewlines),
            observedAt: newObservationObservedAt, notes: newObservationNotes.trimmedOrNil)
    }

    var observationDecision: ObservationDecision? {
        guard let reviewed = observationDraft.reviewedIntent, observationDraft.context == observationDraftContext,
              let patientId = selectedPatient?.id,
              reviewed == newObservationIntent(patientId: patientId, scope: ambulatoryId.trimmedOrNil) else { return nil }
        return observationDraft.decision(for: reviewed)
    }

    private var visibleObservationFeedback: ObservationFeedback? {
        guard let feedback = observationFeedback, feedback.context == observationDraftContext,
              errorMessage == feedback.error, feedback.error != nil || statusMessage == feedback.outcome else { return nil }
        return feedback
    }

    private func showObservationOutcome(_ outcome: String, isFailure: Bool, otherError: String?) {
        let feedback = ObservationFeedback(outcome: outcome, isFailure: isFailure, otherError: otherError,
                                           context: observationDraftContext)
        if !isFailure { statusMessage = outcome }
        errorMessage = feedback.error
        observationFeedback = feedback
    }

    private func showDocumentError(_ message: String) {
        guard let feedback = visibleObservationFeedback else {
            errorMessage = message
            return
        }
        showObservationOutcome(feedback.outcome, isFailure: feedback.isFailure, otherError: message)
    }

    private func observationCreateFailure(_ error: Error, send: ObservationSend) -> Error {
        let reason: String
        switch error {
        case HomeBaseClientError.httpStatus(409, _):
            recordObservation(.conflict, for: send.id)
            return ObservationCreateFailure(errorDescription: "Questo invio non ha aggiunto nulla e non conferma che la misura sia registrata. Aggiorna l’elenco e controlla prima di riscriverla.")
        case HomeBaseClientError.httpStatus(401, _):
            recordObservation(send.outcome, for: send.id)
            return error
        case HomeBaseClientError.httpStatus(400, _), HomeBaseClientError.httpStatus(403, _), HomeBaseClientError.httpStatus(404, _),
             HomeBaseClientError.httpStatus(413, _), HomeBaseClientError.httpStatus(422, _), HomeBaseClientError.territorialPackDisabled,
             HomeBaseClientError.invalidServerURL, HomeBaseClientError.insecureTransport:
            recordObservation(send.outcome, for: send.id)
            let earlier = observationDraft.earlierNotice
            return earlier.isEmpty ? error : ObservationCreateFailure(errorDescription: error.localizedDescription + earlier)
        case HomeBaseClientError.transport:
            reason = error.localizedDescription
        default:
            reason = "Il computer non ha confermato il salvataggio."
        }
        return ObservationCreateFailure(errorDescription: reason + " La misura potrebbe essere già registrata: aggiorna l’elenco e controlla prima di riscriverla.")
    }

    private func rereadObservations(patientId: String, credentials: HomeBasePairedCredentials,
                                    sessionCookie: String, ambulatoryId: String?) async throws {
        while true {
            let generation = workspaceGeneration
            do {
                observations = try await fetchDecryptedObservations(patientId: patientId, credentials: credentials,
                    sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
                return
            } catch is CancellationError where workspaceGeneration != generation {
                continue
            }
        }
    }

    private func observationListFailure(_ error: Error) -> String {
        "elenco non aggiornato: " + (error is CancellationError ? "la lettura è stata interrotta." : error.localizedDescription)
    }

    private struct ServiceCreateIntent: Equatable {
        let serviceName: String
        let items: [ServicePrescriptionItemDraft]
        let prescribedAt: Date
        let status: String
        let category: String
        let priority: String?
        let codeSystem: String?
        let serviceCode: String?
        let clinicalQuestion: String?
        let provider: String?
        let scheduledAt: Date?
        let performedAt: Date?
        let reportReceivedAt: Date?
        let outcomeNote: String?
        let requestReference: String?
        let source: String
        let documentRefs: String?
        let notes: String?
    }

    private struct DiaryEditorSnapshot<EntryType: Equatable>: Equatable {
        let title: String
        let type: EntryType
        let document: ClinicalRichTextEditorDocument
        let attachmentIDs: Set<String>
    }

    private typealias NewDiarySnapshot = DiaryEditorSnapshot<PairedDiaryEntryType>

    private var newDiarySnapshot: NewDiarySnapshot {
        .init(title: newEntryTitle, type: newEntryType, document: newEntryEditorDocument, attachmentIDs: newEntryAttachmentIds)
    }

    private var editedDiarySnapshot: DiaryEditorSnapshot<PairedDiaryEntryType?> {
        .init(title: editEntryTitle, type: editEntryType, document: editEntryEditorDocument, attachmentIDs: editEntryAttachmentIds)
    }

    /// Used only by these two diary writers, after their exclusive operation has
    /// begun. The shared read/runTask invalidation policy remains unchanged.
    private func diaryWriteCurrentness(
        patientID: String, cookie: String, credentials: HomeBasePairedCredentials
    ) -> () -> Bool {
        let login = loginGeneration
        let workspace = workspaceGeneration
        let scope = ambulatoryId.trimmedOrNil
        let server = serverURL
        let pin = tlsPin
        return { [weak self] in
            guard let self else { return false }
            return !Task.isCancelled && self.loginGeneration == login && self.workspaceGeneration == workspace
                && self.selectedPatient?.id == patientID && self.selectedPatientID == patientID
                && self.sessionCookie == cookie && self.pairedCredentials == credentials
                && self.ambulatoryId.trimmedOrNil == scope && self.serverURL == server && self.tlsPin == pin
                && self.connectionState == .pairedOnline
        }
    }

    private func requireEditingEntryReconciliation() {
        editingEntryRequiresReconciliation = true
        editingEntryRemoteReview = nil
    }

    private func prepareEditingEntryReview(from entries: [HomeBaseEntrySummary]) {
        guard editingEntryRequiresReconciliation, let entryID = editingEntryId else { return }
        editingEntryRemoteReview = entries.first { $0.id == entryID && $0.patientId == selectedPatient?.id }
    }

    var canConfirmEditingEntryReconciliation: Bool {
        guard editingEntryRequiresReconciliation, let latest = editingEntryRemoteReview,
              latest.id == editingEntryId, latest.version > (editingEntryVersion ?? 0),
              latest.lockedFields.isEmpty else { return false }
        return canMutateEntry(latest)
    }

    /// A review gesture adopts a freshly read CAS version, not its clinical
    /// contents. The following Save remains a distinct, ordinary versioned PUT.
    func confirmEditingEntryReconciliation() {
        guard canConfirmEditingEntryReconciliation, let latest = editingEntryRemoteReview else { return }
        editingEntryVersion = latest.version
        let latestType = PairedDiaryEntryType(rawValue: latest.type)
        if editEntryType == nil || latestType == nil { editEntryType = latestType }
        editingEntryOriginalContent = latest.content
        editingEntryOriginalAttachmentIds = Set(HomeBaseEntryAttachmentReferencesCodec.decode(latest.attachments))
        editingEntryRequiresReconciliation = false
        editingEntryRemoteReview = nil
        statusMessage = "Confronto confermato. Bozza conservata: Salva modifiche invia la tua versione."
    }

    func updateEditingEntry() async {
        guard canUpdateEditingEntry else { return }
        guard let patientId = selectedPatient?.id,
              let entryId = editingEntryId,
              let version = editingEntryVersion,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        let submitted = editedDiarySnapshot
        let locked = editingEntryLockedFields
        let editorID = editingEntryDraftID
        let scope = ambulatoryId.trimmedOrNil
        let title = submitted.title.trimmingCharacters(in: .whitespacesAndNewlines)
        // Non-negotiable (D11): re-derive content from the transcoder's render
        // of the editor model, compared against the ORIGINAL decrypted HTML to
        // decide whether it actually changed (omit = untouched field).
        let renderedContent = submitted.document.renderedHTML
        let content = renderedContent == editingEntryOriginalContent ? nil : renderedContent
        let type = submitted.type?.rawValue
        // Only touch the sealed attachments field when the operator actually
        // changed the selection in this session (see
        // editingEntryOriginalAttachmentIds above): otherwise omit it so the
        // update never depends on model.attachments having been loaded.
        let attachmentIdsChanged = submitted.attachmentIDs != (editingEntryOriginalAttachmentIds ?? [])
        let attachmentIds = Array(submitted.attachmentIDs)
        let patientAttachmentIds = Set(self.attachments.map(\.id))
        let attachmentCacheMatchesPatient = attachmentsPatientId == patientId
        var isCurrent: () -> Bool = { false }
        await runTask({
            isCurrent = self.diaryWriteCurrentness(patientID: patientId, cookie: sessionCookie, credentials: credentials)
            let attachmentReferences: HomeBaseSealedEntryAttachmentReferences?
            if attachmentIdsChanged {
                guard let masterKey = self.masterKey else { throw PairedCryptoError.keyUnavailable }
                guard attachmentIds.isEmpty || attachmentCacheMatchesPatient else {
                    throw PairedCryptoError.attachmentCacheUnavailable
                }
                attachmentReferences = try ClinicalFieldCrypto.sealEntryAttachmentReferences(
                    patientAttachmentIds: patientAttachmentIds,
                    referencedAttachmentIds: attachmentIds,
                    masterKey: masterKey
                )
            } else {
                attachmentReferences = nil
            }
            let acknowledgement: HomeBaseMutationAcknowledgement
            do {
                acknowledgement = try await self.makeClient().updateEntry(
                    patientId: patientId,
                    entryId: entryId,
                    payload: HomeBaseEntryUpdatePayload(
                        version: version,
                        type: type,
                        title: try self.sealEditedField(title, .title, lockedIn: locked),
                        content: content == nil ? nil : try self.sealEditedField(content, .content, lockedIn: locked),
                        attachmentReferences: attachmentReferences
                    ),
                    credentials: credentials,
                    sessionCookie: sessionCookie,
                    ambulatoryId: scope
                )
            } catch {
                if isCurrent(), self.editingEntryDraftID == editorID {
                    if case HomeBaseClientError.versionConflict = error {
                        self.requireEditingEntryReconciliation()
                    } else if case HomeBaseClientError.httpStatus(409, _) = error {
                        self.requireEditingEntryReconciliation()
                    }
                }
                throw error
            }
            guard isCurrent(), self.editingEntryDraftID == editorID else { return }
            guard acknowledgement.success else { throw HomeBaseClientError.contract }
            let unchanged = self.editedDiarySnapshot == submitted
            if unchanged {
                self.cancelEditingEntry()
            } else {
                // The ACK has no version. Never guess version+1 or automatically
                // rebase changes typed after the submitted snapshot.
                self.requireEditingEntryReconciliation()
            }
            self.statusMessage = unchanged ? "Voce diario aggiornata sul computer."
                : "Voce aggiornata. Le modifiche successive sono ancora nella bozza: confrontale prima di salvare."
            do {
                let entries = try await self.fetchDecryptedEntries(
                    patientId: patientId, credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: scope
                )
                guard isCurrent() else { return }
                self.entries = entries
                self.entriesPatientId = patientId
                if self.editingEntryDraftID == editorID { self.prepareEditingEntryReview(from: entries) }
            } catch {
                guard isCurrent() else { return }
                if case HomeBaseClientError.httpStatus(401, _) = error { throw error }
                self.errorMessage = "Voce aggiornata, ma rilettura diario non riuscita: \(error.localizedDescription)"
            }
        }, canApplyFailure: { isCurrent() })
    }

    func softDeleteEntry(id entryId: String, reason: String?) async {
        guard let entry = entries.first(where: { $0.id == entryId }),
              canMutateEntry(entry) else { return }
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        let trimmedReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines).trimmedOrNil
        await runTask {
            let acknowledgement = try await self.makeClient().updateEntry(
                patientId: patientId,
                entryId: entry.id,
                payload: HomeBaseEntryUpdatePayload(
                    version: entry.version,
                    deletedAt: Date(),
                    deletionReason: try self.sealField(trimmedReason),
                    shouldEncodeDeletionReason: true
                ),
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            guard acknowledgement.success else { throw HomeBaseClientError.contract }
            if self.editingEntryId == entry.id {
                self.cancelEditingEntry()
            }
            self.entries = try await self.fetchDecryptedEntries(
                patientId: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.entriesPatientId = patientId
            self.statusMessage = "Voce diario annullata sul computer."
        }
    }

    func restoreEntry(id entryId: String) async {
        guard let entry = entries.first(where: { $0.id == entryId }),
              canRestoreEntry(entry) else { return }
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        await runTask {
            let acknowledgement = try await self.makeClient().updateEntry(
                patientId: patientId,
                entryId: entry.id,
                payload: HomeBaseEntryUpdatePayload(
                    version: entry.version,
                    deletedAt: nil,
                    deletionReason: nil,
                    shouldEncodeDeletedAt: true,
                    shouldEncodeDeletionReason: true
                ),
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            guard acknowledgement.success else { throw HomeBaseClientError.contract }
            self.entries = try await self.fetchDecryptedEntries(
                patientId: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.entriesPatientId = patientId
            self.statusMessage = "Voce diario ripristinata sul computer."
        }
    }

    func loadSelectedPatientTherapies() async {
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        await runTask {
            self.therapies = try await self.fetchDecryptedTherapies(
                patientId: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.cancelEditingTherapy()
            self.statusMessage = "\(self.therapies.count) terapie caricate."
        }
    }

    /// The selected patient's diagnoses (decoded), for the therapy diagnosis-link picker.
    var currentPatientDiagnoses: [ClinicalDiagnosis] {
        guard let detail = selectedPatient else { return [] }
        return DiagnosesCodec.decode(detail.diagnoses)
    }

    static let storedTherapyDiagnosisNameTag = "#diagnosi-storica"

    var newTherapyDiagnosisChoices: [PairedTherapyDiagnosisChoice] {
        currentPatientDiagnoses.map { PairedTherapyDiagnosisChoice(tag: $0.code, label: $0.displayText) }
    }

    var editTherapyDiagnosisChoices: [PairedTherapyDiagnosisChoice] {
        let listed = newTherapyDiagnosisChoices
        let name = editTherapySavedDiagnosisName
        guard let code = editTherapySavedDiagnosisCode else {
            guard let name else { return listed }
            return [PairedTherapyDiagnosisChoice(tag: Self.storedTherapyDiagnosisNameTag, label: name)] + listed
        }
        if listed.contains(where: { $0.tag == code }) { return listed }
        let label = ClinicalDiagnosis(code: code, description: name ?? "", system: nil).displayText
        return [PairedTherapyDiagnosisChoice(tag: code, label: label)] + listed
    }

    // Resolve the display name for a linked diagnosis code from the patient's diagnoses.
    // diagnosisCode/diagnosisName are PLAINTEXT on therapy (only motivation/deletion_reason
    // are encrypted), so no sealing here.
    private func therapyDiagnosisName(forCode code: String?) -> String? {
        guard let code, !code.isEmpty else { return nil }
        return currentPatientDiagnoses.first { $0.code == code }?.description
    }

    func scheduleNewTherapyDrugCatalogSearch() {
        scheduleDrugCatalogSearch(target: .newTherapy)
    }

    func scheduleEditTherapyDrugCatalogSearch() {
        scheduleDrugCatalogSearch(target: .editTherapy)
    }

    func selectNewTherapyDrugCatalogResult(_ drug: HomeBaseDrugSummary) {
        let draft = CatalogSelection.applying(
            drug,
            to: TherapyCatalogDraft(
                drugName: newTherapyDrugName,
                aic: newTherapyAIC,
                atc: newTherapyATC,
                activePrinciple: newTherapyActivePrinciple
            )
        )
        newTherapyDrugName = draft.drugName
        newTherapyAIC = draft.aic
        newTherapyATC = draft.atc
        newTherapyActivePrinciple = draft.activePrinciple
        resetNewTherapyDrugCatalogSearch(clearAvailability: false)
    }

    func selectEditTherapyDrugCatalogResult(_ drug: HomeBaseDrugSummary) {
        let draft = CatalogSelection.applying(
            drug,
            to: TherapyCatalogDraft(
                drugName: editTherapyDrugName,
                aic: editTherapyAIC,
                atc: editTherapyATC,
                activePrinciple: editTherapyActivePrinciple
            )
        )
        editTherapyDrugName = draft.drugName
        editTherapyAIC = draft.aic
        editTherapyATC = draft.atc
        editTherapyActivePrinciple = draft.activePrinciple
        resetEditTherapyDrugCatalogSearch(clearAvailability: false)
    }

    func createTherapyForSelectedPatient() async {
        guard canCreateTherapy else { return }
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        let scope = ambulatoryId.trimmedOrNil
        let draftID = therapyCreateRetry.id
        let diagnosisCode = newTherapyDiagnosisCode.trimmedOrNil
        let intent = TherapyCreateIntent(drugName: newTherapyDrugName.trimmingCharacters(in: .whitespacesAndNewlines),
            aic: newTherapyAIC.trimmedOrNil, atc: newTherapyATC.trimmedOrNil,
            activePrinciple: newTherapyActivePrinciple.trimmedOrNil, diagnosisCode: diagnosisCode,
            diagnosisName: therapyDiagnosisName(forCode: diagnosisCode),
            dosage: newTherapyDosage.trimmingCharacters(in: .whitespacesAndNewlines), status: newTherapyStatus.rawValue,
            startDate: newTherapyStartDate, endDate: newTherapyHasEndDate ? newTherapyEndDate : nil,
            motivation: newTherapyMotivation.trimmedOrNil)
        await runTask {
            let validate = self.patientReadValidator(patientId: patientId, credentials: credentials,
                sessionCookie: sessionCookie, ambulatoryId: scope)
            try validate()
            let persisted = try self.therapyCreateRetry.prepare(intent) {
                HomeBaseTherapyCreatePayload(id: draftID, drugName: intent.drugName, aic: intent.aic, atc: intent.atc,
                    activePrinciple: intent.activePrinciple, diagnosisCode: intent.diagnosisCode, diagnosisName: intent.diagnosisName,
                    dosage: intent.dosage, status: intent.status, startDate: intent.startDate,
                    endDate: intent.endDate, motivation: try self.sealField(intent.motivation))
            }
            _ = try await self.makeClient().createTherapy(patientId: patientId, payload: persisted,
                credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: scope)
            try validate()
            self.resetNewTherapyForm()
            self.therapies = try await self.fetchDecryptedTherapies(
                patientId: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.statusMessage = "Terapia inviata al computer."
        }
    }

    func startEditingTherapy(_ therapy: HomeBaseTherapySummary) {
        guard canMutateTherapy(therapy) else { return }
        editingTherapyId = therapy.id
        editingTherapyVersion = therapy.version
        editTherapyDrugName = therapy.drugName
        editTherapyAIC = therapy.aic ?? ""
        editTherapyATC = therapy.atc ?? ""
        editTherapyActivePrinciple = therapy.activePrinciple ?? ""
        editTherapyDosage = therapy.dosage
        editTherapyMotivation = therapy.motivation ?? ""
        editingTherapyLockedFields = therapy.lockedFields
        editTherapySavedEndDate = therapy.endDate
        editTherapySavedStatus = PairedTherapyStatus(rawValue: therapy.status)
        editTherapyStatus = editTherapySavedStatus ?? .active
        editTherapyHasStart = therapy.startDate != nil
        editTherapyStartDate = therapy.startDate ?? Date()
        editTherapyHasEndDate = therapy.endDate != nil
        editTherapyEndDate = therapy.endDate ?? Date()
        editTherapySavedDiagnosisCode = therapy.diagnosisCode?.trimmedOrNil
        editTherapySavedDiagnosisName = therapy.diagnosisName?.trimmedOrNil
        editTherapyDiagnosisCode = editTherapySavedDiagnosisCode
            ?? (editTherapySavedDiagnosisName == nil ? "" : Self.storedTherapyDiagnosisNameTag)
        resetEditTherapyDrugCatalogSearch(clearAvailability: false)
        statusMessage = "Modifica terapia pronta."
    }

    func cancelEditingTherapy() {
        editingTherapyId = nil
        editingTherapyVersion = nil
        editTherapyDrugName = ""
        editTherapyAIC = ""
        editTherapyATC = ""
        editTherapyActivePrinciple = ""
        editTherapyDosage = ""
        editTherapyMotivation = ""
        editingTherapyLockedFields = []
        editTherapyStatus = .active
        editTherapySavedStatus = nil
        editTherapyStartDate = Date()
        editTherapyHasEndDate = false
        editTherapyEndDate = Date()
        editTherapyDiagnosisCode = ""
        editTherapySavedDiagnosisCode = nil
        editTherapySavedDiagnosisName = nil
        resetEditTherapyDrugCatalogSearch(clearAvailability: false)
    }

    func updateEditingTherapy() async {
        guard canUpdateEditingTherapy else { return }
        guard let patientId = selectedPatient?.id,
              let therapyId = editingTherapyId,
              let version = editingTherapyVersion,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        let drugName = editTherapyDrugName.trimmingCharacters(in: .whitespacesAndNewlines)
        let aic = editTherapyAIC.trimmingCharacters(in: .whitespacesAndNewlines)
        let atc = editTherapyATC.trimmingCharacters(in: .whitespacesAndNewlines)
        let activePrinciple = editTherapyActivePrinciple.trimmingCharacters(in: .whitespacesAndNewlines)
        let dosage = editTherapyDosage.trimmingCharacters(in: .whitespacesAndNewlines)
        let motivation = editTherapyMotivation.trimmingCharacters(in: .whitespacesAndNewlines)
        let locked = editingTherapyLockedFields
        let selectedDiagnosis = editTherapyDiagnosisCode.trimmedOrNil
        let diagnosisCode = selectedDiagnosis == Self.storedTherapyDiagnosisNameTag ? nil : selectedDiagnosis
        let diagnosisName = therapyDiagnosisName(forCode: diagnosisCode)
        let clearsDiagnosis = selectedDiagnosis == nil
            && (editTherapySavedDiagnosisCode != nil || editTherapySavedDiagnosisName != nil)
        await runTask {
            let acknowledgement = try await self.makeClient().updateTherapy(
                patientId: patientId,
                therapyId: therapyId,
                payload: HomeBaseTherapyUpdatePayload(
                    version: version,
                    drugName: drugName,
                    aic: aic,
                    atc: atc,
                    activePrinciple: activePrinciple,
                    diagnosisCode: diagnosisCode,
                    diagnosisName: diagnosisName,
                    clearsDiagnosis: clearsDiagnosis,
                    dosage: dosage,
                    status: self.editTherapyStatus.rawValue,
                    startDate: self.editTherapyHasStart ? self.editTherapyStartDate : nil,
                    endDate: self.editTherapyHasEndDate ? self.editTherapyEndDate : nil,
                    shouldEncodeEndDate: true,
                    motivation: try self.sealEditedField(motivation, .motivation, lockedIn: locked)
                ),
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            guard acknowledgement.success else { throw HomeBaseClientError.contract }
            self.cancelEditingTherapy()
            self.therapies = try await self.fetchDecryptedTherapies(
                patientId: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.statusMessage = "Terapia aggiornata sul computer."
        }
    }

    func softDeleteTherapy(id therapyId: String) async {
        guard let therapy = therapies.first(where: { $0.id == therapyId }),
              canMutateTherapy(therapy) else { return }
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        await runTask {
            let acknowledgement = try await self.makeClient().updateTherapy(
                patientId: patientId,
                therapyId: therapy.id,
                payload: HomeBaseTherapyUpdatePayload(
                    version: therapy.version,
                    deletedAt: Date(),
                    deletionReason: try self.sealField("mobile-paired-operator-cancelled")
                ),
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            guard acknowledgement.success else { throw HomeBaseClientError.contract }
            if self.editingTherapyId == therapy.id {
                self.cancelEditingTherapy()
            }
            self.therapies = try await self.fetchDecryptedTherapies(
                patientId: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.statusMessage = "Terapia annullata sul computer."
        }
    }

    func loadSelectedPatientCheckups() async {
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        await runTask {
            self.checkups = try await self.fetchDecryptedCheckups(
                patientId: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.cancelEditingCheckup()
            self.statusMessage = "\(self.checkups.count) controlli caricati."
        }
    }

    func createCheckupForSelectedPatient() async {
        guard canCreateCheckup else { return }
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        let title = newCheckupTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let notes = newCheckupNotes.trimmedOrNil
        await runTask {
            _ = try await self.makeClient().createCheckup(
                patientId: patientId,
                payload: HomeBaseCheckupCreatePayload(
                    date: self.newCheckupDate,
                    title: title,
                    status: self.newCheckupStatus.rawValue,
                    notes: try self.sealField(notes),
                    source: self.newCheckupSource
                ),
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.resetNewCheckupForm()
            self.checkups = try await self.fetchDecryptedCheckups(
                patientId: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.statusMessage = "Controllo inviato al computer."
        }
    }

    func startEditingCheckup(_ checkup: HomeBaseCheckupSummary) {
        guard canMutateCheckup(checkup) else { return }
        editingCheckupId = checkup.id
        editingCheckupVersion = checkup.version
        editCheckupTitle = checkup.title
        editCheckupNotes = checkup.notes ?? ""
        editingCheckupLockedFields = checkup.lockedFields
        editCheckupSavedStatus = PairedCheckupStatus(rawValue: checkup.status)
        editCheckupStatus = editCheckupSavedStatus ?? .pending
        editCheckupDate = checkup.date
        statusMessage = "Modifica controllo pronta."
    }

    func cancelEditingCheckup() {
        editingCheckupId = nil
        editingCheckupVersion = nil
        editCheckupTitle = ""
        editCheckupNotes = ""
        editingCheckupLockedFields = []
        editCheckupStatus = .pending
        editCheckupSavedStatus = nil
        editCheckupDate = Date()
    }

    func updateEditingCheckup() async {
        guard canUpdateEditingCheckup else { return }
        guard let patientId = selectedPatient?.id,
              let checkupId = editingCheckupId,
              let version = editingCheckupVersion,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        let title = editCheckupTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let notes = editCheckupNotes.trimmingCharacters(in: .whitespacesAndNewlines)
        let locked = editingCheckupLockedFields
        await runTask {
            let acknowledgement = try await self.makeClient().updateCheckup(
                patientId: patientId,
                checkupId: checkupId,
                payload: HomeBaseCheckupUpdatePayload(
                    version: version,
                    date: self.editCheckupDate,
                    title: title,
                    status: self.editCheckupStatus.rawValue,
                    notes: try self.sealEditedField(notes, .notes, lockedIn: locked)
                ),
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            guard acknowledgement.success else { throw HomeBaseClientError.contract }
            self.cancelEditingCheckup()
            self.checkups = try await self.fetchDecryptedCheckups(
                patientId: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.statusMessage = "Controllo aggiornato sul computer."
        }
    }

    func softDeleteCheckup(id checkupId: String) async {
        guard let checkup = checkups.first(where: { $0.id == checkupId }),
              canMutateCheckup(checkup) else { return }
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        await runTask {
            let acknowledgement = try await self.makeClient().updateCheckup(
                patientId: patientId,
                checkupId: checkup.id,
                payload: HomeBaseCheckupUpdatePayload(
                    version: checkup.version,
                    deletedAt: Date(),
                    deletionReason: try self.sealField("mobile-paired-operator-cancelled")
                ),
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            guard acknowledgement.success else { throw HomeBaseClientError.contract }
            if self.editingCheckupId == checkup.id {
                self.cancelEditingCheckup()
            }
            self.checkups = try await self.fetchDecryptedCheckups(
                patientId: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.statusMessage = "Controllo annullato sul computer."
        }
    }

    func loadSelectedPatientObservations() async {
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        await runTask {
            self.observations = try await self.fetchDecryptedObservations(
                patientId: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.cancelEditingObservation()
            self.statusMessage = "\(self.observations.count) osservazioni caricate."
        }
    }

    func createObservationForSelectedPatient(asNew: Bool = false) async {
        guard canCreateObservation, !asNew || observationDecision != nil else { return }
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        let scope = ambulatoryId.trimmedOrNil
        let intent = newObservationIntent(patientId: patientId, scope: scope)
        let context = observationDraftContext
        restoreObservationSends()
        var draftID = observationDraft.id
        let isCurrent = { self.observationDraft.id == draftID && self.observationDraftContext == context }
        await runTask({
            try Task.checkCancellation()
            let generation = self.workspaceGeneration
            self.statusMessage = nil
            self.observationDraft.reviewedIntent = nil
            if !asNew, self.observationDraft.decision(for: intent) != nil {
                let outcome = self.observationDraft.isConfirmed(intent) ? "Misura già registrata" : "Misura non inviata"
                do {
                    try await self.rereadObservations(patientId: patientId, credentials: credentials,
                        sessionCookie: sessionCookie, ambulatoryId: scope)
                } catch {
                    guard isCurrent() else { throw CancellationError() }
                    if case HomeBaseClientError.httpStatus(401, _) = error { throw error }
                    throw ObservationCreateFailure(errorDescription: outcome + ", " + self.observationListFailure(error))
                }
                guard isCurrent() else { return }
                self.observationDraft.reviewedIntent = intent
                self.showObservationOutcome(outcome + ". Controlla l’elenco.", isFailure: false, otherError: self.errorMessage)
                return
            }
            let send: ObservationSend
            if let previous = self.observationDraft.resendable(intent) {
                send = previous
            } else {
                send = ObservationSend(intent: intent, id: UUID().uuidString, sealedNotes: try self.sealField(intent.notes))
            }
            let client = self.makeClient()
            var sending = self.observationDraft
            if !sending.sends.contains(where: { $0.id == send.id }) { sending.sends.append(send) }
            sending.lastSentID = send.id
            sending.record(.uncertain, for: send.id)
            do {
                try self.storeObservationSends(of: sending)
            } catch {
                throw ObservationCreateFailure(errorDescription: "Misura non inviata: impossibile annotare l’invio su questo dispositivo. Controlla lo spazio libero o accedi di nuovo, poi riprova.")
            }
            self.observationDraft = sending
            do {
                _ = try await client.createObservation(patientId: patientId, payload: send.payload,
                    credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: scope)
            } catch {
                guard isCurrent() else { throw CancellationError() }
                throw self.observationCreateFailure(error, send: send)
            }
            guard isCurrent() else { return }
            self.recordObservation(.confirmed, for: send.id)
            let earlier = self.observationDraft.earlierNotice
            let unchanged = self.newObservationIntent(patientId: patientId, scope: scope) == intent
            if unchanged, self.workspaceGeneration == generation {
                let next = self.observationDraft.afterClosingForm(confirming: intent)
                try? self.storeObservationSends(of: next)
                self.resetNewObservationForm()
                self.observationDraft = next
                draftID = next.id
            }
            let receipt = "Osservazione inviata al computer."
                + (unchanged ? "" : " Le modifiche successive sono ancora nel modulo.") + earlier
            self.showObservationOutcome(receipt, isFailure: false, otherError: self.errorMessage)
            do {
                try await self.rereadObservations(patientId: patientId, credentials: credentials,
                    sessionCookie: sessionCookie, ambulatoryId: scope)
            } catch {
                guard isCurrent() else { return }
                if case HomeBaseClientError.httpStatus(401, _) = error { self.applyPatientLoadFailure(error) }
                self.showObservationOutcome("Osservazione registrata sul computer, ma " + self.observationListFailure(error) + earlier,
                    isFailure: true, otherError: self.visibleObservationFeedback?.otherError)
            }
        }, outlivesOtherOperations: isCurrent, showFailure: {
            self.showObservationOutcome($0, isFailure: true, otherError: self.errorMessage)
        })
    }

    func startEditingObservation(_ observation: HomeBaseObservationSummary) {
        guard canMutateObservation(observation) else { return }
        editingObservationId = observation.id
        editingObservationVersion = observation.version
        editObservationDisplay = observation.display
        editObservationCode = observation.code
        editObservationValue = observation.value
        editObservationUnitCode = observation.unitCode
        editObservationNotes = observation.notes ?? ""
        editingObservationLockedFields = observation.lockedFields
        editObservationObservedAt = observation.observedAt
        statusMessage = "Modifica osservazione pronta."
    }

    func cancelEditingObservation() {
        editingObservationId = nil
        editingObservationVersion = nil
        editObservationDisplay = ""
        editObservationCode = ""
        editObservationValue = ""
        editObservationUnitCode = ""
        editObservationNotes = ""
        editingObservationLockedFields = []
        editObservationObservedAt = Date()
    }

    func updateEditingObservation() async {
        guard canUpdateEditingObservation else { return }
        guard let patientId = selectedPatient?.id,
              let observationId = editingObservationId,
              let version = editingObservationVersion,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        let display = editObservationDisplay.trimmingCharacters(in: .whitespacesAndNewlines)
        let code = editObservationCode.trimmingCharacters(in: .whitespacesAndNewlines)
        let value = editObservationValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let unitCode = editObservationUnitCode.trimmingCharacters(in: .whitespacesAndNewlines)
        let notes = editObservationNotes.trimmingCharacters(in: .whitespacesAndNewlines)
        let locked = editingObservationLockedFields
        await runTask {
            let acknowledgement = try await self.makeClient().updateObservation(
                patientId: patientId,
                observationId: observationId,
                payload: HomeBaseObservationUpdatePayload(
                    version: version,
                    code: code,
                    display: display,
                    unitCode: unitCode,
                    value: value,
                    observedAt: self.editObservationObservedAt,
                    notes: try self.sealEditedField(notes, .notes, lockedIn: locked)
                ),
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            guard acknowledgement.success else { throw HomeBaseClientError.contract }
            self.cancelEditingObservation()
            self.observations = try await self.fetchDecryptedObservations(
                patientId: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.statusMessage = "Osservazione aggiornata sul computer."
        }
    }

    func softDeleteObservation(id observationId: String) async {
        guard let observation = observations.first(where: { $0.id == observationId }),
              canMutateObservation(observation) else { return }
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        await runTask {
            let acknowledgement = try await self.makeClient().updateObservation(
                patientId: patientId,
                observationId: observation.id,
                payload: HomeBaseObservationUpdatePayload(
                    version: observation.version,
                    deletedAt: Date(),
                    deletionReason: try self.sealField("mobile-paired-operator-cancelled")
                ),
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            guard acknowledgement.success else { throw HomeBaseClientError.contract }
            if self.editingObservationId == observation.id {
                self.cancelEditingObservation()
            }
            self.observations = try await self.fetchDecryptedObservations(
                patientId: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.statusMessage = "Osservazione annullata sul computer."
        }
    }

    func scheduleNewObservationCodeTerminologySearch() {
        scheduleObservationTerminologySearch(target: .newCode)
    }

    func scheduleNewObservationUnitTerminologySearch() {
        scheduleObservationTerminologySearch(target: .newUnit)
    }

    func scheduleEditObservationCodeTerminologySearch() {
        scheduleObservationTerminologySearch(target: .editCode)
    }

    func scheduleEditObservationUnitTerminologySearch() {
        scheduleObservationTerminologySearch(target: .editUnit)
    }

    func selectNewObservationCodeTerminology(_ item: HomeBaseTerminologyItem) {
        newObservationCode = item.code
        newObservationDisplay = item.display
        resetObservationTerminologySearch(target: .newCode)
    }

    func selectNewObservationUnitTerminology(_ item: HomeBaseTerminologyItem) {
        newObservationUnitCode = item.code
        resetObservationTerminologySearch(target: .newUnit)
    }

    func selectEditObservationCodeTerminology(_ item: HomeBaseTerminologyItem) {
        editObservationCode = item.code
        editObservationDisplay = item.display
        resetObservationTerminologySearch(target: .editCode)
    }

    func selectEditObservationUnitTerminology(_ item: HomeBaseTerminologyItem) {
        editObservationUnitCode = item.code
        resetObservationTerminologySearch(target: .editUnit)
    }

    func loadSelectedPatientServicePrescriptions() async {
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        await runTask {
            self.servicePrescriptions = try await self.fetchServicePrescriptions(
                patientId: patientId, credentials: credentials, sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil)
            self.servicePrescriptionItems = try await self.fetchServicePrescriptionItems(
                patientId: patientId, credentials: credentials, sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil)
            self.statusMessage = "\(self.servicePrescriptions.count) prescrizioni di prestazioni caricate."
        }
    }

    func createServicePrescriptionForSelectedPatient() async {
        guard canCreateServicePrescription else { return }
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        let serviceName = newServiceName.trimmingCharacters(in: .whitespacesAndNewlines)
        let scope = ambulatoryId.trimmedOrNil
        let parentId = serviceCreateRetry.id
        let intent = ServiceCreateIntent(
            serviceName: serviceName,
            items: ServicePrescriptionParsing.parseItemDrafts(newServiceItemsText, fallbackName: serviceName),
            prescribedAt: newServicePrescribedAt,
            status: newServiceStatus.rawValue,
            category: newServiceCategory.rawValue,
            priority: newServicePriority.rawValue,
            codeSystem: newServiceCodeSystem.trimmedOrNil,
            serviceCode: newServiceCode.trimmedOrNil,
            clinicalQuestion: newServiceClinicalQuestion.trimmedOrNil,
            provider: newServiceProvider.trimmedOrNil,
            scheduledAt: newServiceHasScheduledAt ? newServiceScheduledAt : nil,
            performedAt: newServiceHasPerformedAt ? newServicePerformedAt : nil,
            reportReceivedAt: newServiceHasReportReceivedAt ? newServiceReportReceivedAt : nil,
            outcomeNote: newServiceOutcomeNote.trimmedOrNil,
            requestReference: newServiceRequestReference.trimmedOrNil,
            source: newServiceSource.rawValue,
            documentRefs: newServiceDocumentRefs.trimmedOrNil,
            notes: newServiceNotes.trimmedOrNil
        )
        await runTask {
            let validate = self.patientReadValidator(patientId: patientId, credentials: credentials,
                sessionCookie: sessionCookie, ambulatoryId: scope)
            try validate()
            let prepared = try self.serviceCreateRetry.prepare(intent) {
                let items = try intent.items.enumerated().map { index, draft in
                    HomeBaseServicePrescriptionItemCreatePayload(
                        id: parentId + "-\(index + 1)",
                        prescriptionId: parentId,
                        serviceName: try self.sealField(draft.serviceName) ?? "",
                        ordinal: index + 1,
                        status: intent.status,
                        category: intent.category,
                        codeSystem: intent.codeSystem,
                        serviceCode: ServicePrescriptionParsing.childServiceCode(
                            for: draft,
                            inheritedServiceCode: intent.items.count == 1 ? intent.serviceCode : nil
                        ),
                        matchStatus: draft.serviceCode == nil ? "unmatched" : "manual",
                        scheduledAt: intent.scheduledAt,
                        performedAt: intent.performedAt,
                        reportReceivedAt: intent.reportReceivedAt,
                        outcomeNote: try self.sealField(intent.outcomeNote)
                    )
                }
                return HomeBaseServicePrescriptionCreatePayload(
                    id: parentId,
                    patientId: patientId,
                    prescribedAt: intent.prescribedAt,
                    serviceName: try self.sealField(intent.serviceName) ?? "",
                    status: intent.status,
                    category: intent.category,
                    priority: intent.priority,
                    codeSystem: intent.codeSystem,
                    serviceCode: intent.serviceCode,
                    clinicalQuestion: try self.sealField(intent.clinicalQuestion),
                    provider: try self.sealField(intent.provider),
                    scheduledAt: intent.scheduledAt,
                    performedAt: intent.performedAt,
                    reportReceivedAt: intent.reportReceivedAt,
                    outcomeNote: try self.sealField(intent.outcomeNote),
                    requestReference: try self.sealField(intent.requestReference),
                    source: intent.source,
                    documentRefs: try self.sealField(intent.documentRefs),
                    notes: try self.sealField(intent.notes),
                    items: items
                )
            }
            let created = try await self.makeClient().createServicePrescription(payload: prepared,
                credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: scope)
            guard created.id == parentId else { throw HomeBaseClientError.contract }
            try validate()
            self.resetNewServicePrescriptionForm()
            self.servicePrescriptions = try await self.fetchServicePrescriptions(
                patientId: patientId, credentials: credentials, sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil)
            self.servicePrescriptionItems = try await self.fetchServicePrescriptionItems(
                patientId: patientId, credentials: credentials, sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil)
            self.statusMessage = "Prescrizione prestazioni registrata."
        }
    }

    func bookServicePrescription(_ prescription: HomeBaseServicePrescriptionSummary) async {
        let scheduledAt = prescription.scheduledAt ?? Date()
        await updateServicePrescriptionWithItems(
            prescription,
            status: .booked,
            payload: { items in
                HomeBaseServicePrescriptionUpdatePayload(
                    version: prescription.version,
                    status: PairedServicePrescriptionStatus.booked.rawValue,
                    scheduledAt: .value(scheduledAt),
                    items: items
                )
            },
            successMessage: "Prestazione prenotata."
        )
    }

    func performServicePrescription(_ prescription: HomeBaseServicePrescriptionSummary) async {
        let performedAt = prescription.performedAt ?? Date()
        await updateServicePrescriptionWithItems(
            prescription,
            status: .performed,
            payload: { items in
                HomeBaseServicePrescriptionUpdatePayload(
                    version: prescription.version,
                    status: PairedServicePrescriptionStatus.performed.rawValue,
                    performedAt: .value(performedAt),
                    items: items
                )
            },
            successMessage: "Prestazione eseguita."
        )
    }

    func receiveServicePrescriptionReport(_ prescription: HomeBaseServicePrescriptionSummary) async {
        let reportReceivedAt = prescription.reportReceivedAt ?? Date()
        await updateServicePrescriptionWithItems(
            prescription,
            status: .reportReceived,
            payload: { items in
                HomeBaseServicePrescriptionUpdatePayload(
                    version: prescription.version,
                    status: PairedServicePrescriptionStatus.reportReceived.rawValue,
                    reportReceivedAt: .value(reportReceivedAt),
                    items: items
                )
            },
            successMessage: "Referto prestazione ricevuto."
        )
    }

    func cancelServicePrescription(_ prescription: HomeBaseServicePrescriptionSummary) async {
        await updateServicePrescriptionWithItems(
            prescription,
            status: .cancelled,
            payload: { items in
                HomeBaseServicePrescriptionUpdatePayload(
                    version: prescription.version,
                    status: PairedServicePrescriptionStatus.cancelled.rawValue,
                    items: items
                )
            },
            successMessage: "Prescrizione prestazioni annullata."
        )
    }

    func loadSelectedPatientProstheticPrescriptions() async {
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        await runTask {
            self.prostheticPrescriptions = try await self.fetchProstheticPrescriptions(
                patientId: patientId, credentials: credentials, sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil)
            self.statusMessage = "\(self.prostheticPrescriptions.count) prescrizioni protesiche caricate."
        }
    }

    func createProstheticPrescriptionForSelectedPatient() async {
        guard canCreateProstheticPrescription else { return }
        guard let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        let description = newProstheticDescription.trimmingCharacters(in: .whitespacesAndNewlines)
        await runTask {
            _ = try await self.makeClient().createProstheticPrescription(
                payload: HomeBaseProstheticPrescriptionCreatePayload(
                    patientId: patientId,
                    prescribedAt: self.newProstheticPrescribedAt,
                    description: try self.sealField(description) ?? "",
                    status: self.newProstheticStatus.rawValue,
                    category: self.newProstheticCategory.rawValue,
                    isoCode: self.newProstheticISOCode.trimmedOrNil,
                    measures: try self.sealField(self.newProstheticMeasures.trimmedOrNil),
                    clinicalReason: try self.sealField(self.newProstheticClinicalReason.trimmedOrNil),
                    regionalPrescriptionId: try self.sealField(self.newProstheticRegionalPrescriptionId.trimmedOrNil),
                    supplier: try self.sealField(self.newProstheticSupplier.trimmedOrNil),
                    collaudoAt: self.newProstheticHasCollaudoAt ? self.newProstheticCollaudoAt : nil,
                    collaudoOutcome: try self.sealField(self.newProstheticCollaudoOutcome.trimmedOrNil),
                    source: self.newProstheticSource.rawValue,
                    documentRefs: try self.sealField(self.newProstheticDocumentRefs.trimmedOrNil),
                    notes: try self.sealField(self.newProstheticNotes.trimmedOrNil)
                ),
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            self.resetNewProstheticPrescriptionForm()
            self.prostheticPrescriptions = try await self.fetchProstheticPrescriptions(
                patientId: patientId, credentials: credentials, sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil)
            self.statusMessage = "Prescrizione protesica registrata."
        }
    }

    func markProstheticPrescriptionTested(_ prescription: HomeBaseProstheticPrescriptionSummary) async {
        guard canTestProstheticPrescription(prescription),
              let patientId = selectedPatient?.id,
              let sessionCookie,
              let credentials = pairedCredentials else { return }
        await runTask {
            let acknowledgement = try await self.makeClient().updateProstheticPrescription(
                prescriptionId: prescription.id,
                payload: HomeBaseProstheticPrescriptionUpdatePayload(
                    version: prescription.version,
                    status: PairedProstheticPrescriptionStatus.tested.rawValue,
                    collaudoAt: .value(prescription.collaudoAt ?? Date())
                ),
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            guard acknowledgement.success else { throw HomeBaseClientError.contract }
            self.prostheticPrescriptions = try await self.fetchProstheticPrescriptions(
                patientId: patientId, credentials: credentials, sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil)
            self.statusMessage = "Collaudo registrato."
        }
    }

    func dismissFHIRWarningValidation() {
        pendingFHIRWarningValidation = nil
    }

    func prepareFHIRExport(confirmWarnings: Bool = false) async {
        guard canPrepareFHIRExport,
              let patient = selectedPatient,
              let sessionCookie,
              let credentials = pairedCredentials else { return }
        let scope = ambulatoryId.trimmedOrNil
        await runTask {
            let validate = self.patientReadValidator(patientId: patient.id, credentials: credentials,
                sessionCookie: sessionCookie, ambulatoryId: scope)
            try validate()
            let validation = try await self.makeClient().fetchFseValidatePatient(
                patientId: patient.id,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: scope
            )
            try validate()
            let errorCount = validation.totalErrorCount
            let warningCount = validation.totalWarningCount
            if validation.hasErrors {
                self.pendingFHIRWarningValidation = nil
                self.patientFHIRExportURL = nil
                self.statusMessage = "Export FHIR bloccato: \(errorCount) errori del controllo locale da correggere."
                return
            }
            if validation.hasWarnings && !confirmWarnings {
                self.pendingFHIRWarningValidation = validation
                self.statusMessage = "Export FHIR richiede conferma: \(warningCount) avvisi del controllo locale."
                return
            }
            self.pendingFHIRWarningValidation = nil
            let input = FHIRBundleDTOAdapter.input(
                patient: patient,
                entries: self.entries,
                therapies: self.therapies,
                checkups: self.checkups,
                observations: self.observations,
                generatedAt: Self.fhirTimestamp(Date())
            )
            let data = try FHIRBundleDTOAdapter.encodedBundleData(input: input)
            let url = FileManager.default.temporaryDirectory
                .appendingPathComponent(FHIRBundleDTOAdapter.exportFileName(patient: patient))
            try data.write(to: url, options: [.atomic])
            self.patientFHIRExportURL = url
            self.statusMessage = "Export FHIR pronto per la condivisione."
        }
    }

    // D3 (S3, lane PRREG): "Prescrittivo regionale" copia il CF decifrato in
    // clipboard e apre la dashboard PRREG nel browser di sistema. La scheda
    // paziente resta aperta (terapie e prescrizioni gia' visibili): nessuna
    // prescrizione nativa, l'handoff resta assistito nel portale con
    // l'autenticazione personale del medico. Scelta per il caso senza CF: il
    // portale si apre comunque (e' una dashboard generica, non un deep-link sul
    // paziente), ma il messaggio dichiara onestamente che il CF non e' stato
    // copiato invece di affermare un'azione che non e' avvenuta.
    func openPrregHandoff() async {
        guard showsLombardyFeatures else {
            errorMessage = HomeBaseClientError.territorialPackDisabled.localizedDescription
            return
        }
        guard let patient = selectedPatient else { return }
        statusMessage = nil
        errorMessage = nil

        if let taxCode = patient.taxCode.trimmedOrNil {
            let didCopy = await systemActions.copyToSystemClipboard(taxCode)
            let didOpen = await systemActions.openExternalURL(SissPortalURLs.prescrittivoRegionale)

            switch (didCopy, didOpen) {
            case (true, true):
                statusMessage = "CF copiato. Portale regionale aperto nel browser."
            case (false, true):
                errorMessage = "Portale regionale aperto, ma la copia del CF non è riuscita."
            case (true, false):
                errorMessage = "CF copiato, ma l'apertura del portale regionale non è riuscita."
            case (false, false):
                errorMessage = "Copia del CF e apertura del portale regionale non riuscite."
            }
        } else {
            let didOpen = await systemActions.openExternalURL(SissPortalURLs.prescrittivoRegionale)
            if didOpen {
                statusMessage = "CF non disponibile per questo paziente. Portale regionale aperto nel browser."
            } else {
                errorMessage = "CF non disponibile per questo paziente. Apertura del portale regionale non riuscita."
            }
        }
    }

    // MARK: - S6 (Wave 5): documents archive, insights, follow-up, FSE single-record

    /// documentInsights is already part of the decrypted patient detail (no new
    /// endpoint, no new capability: D13 does not gate this, only the attachments
    /// family in D1/D7-bis does). Decoded read-only for the Archivio Intelligente
    /// and Evidence Stack surfaces.
    var documentInsights: [ClinicalDocumentInsight] {
        DocumentInsightsCodec.decode(selectedPatient?.documentInsights)
    }

    /// "Referti recenti" tile row (web: app/patients/[id]/modules/page.tsx:266,
    /// `documentInsights.slice(0, 4)`): first 4 in stored order, no re-sort.
    var evidenceStackInsights: [ClinicalDocumentInsight] {
        Array(documentInsights.prefix(4))
    }

    /// Follow-up suggestions projected from document insights (D13, port of
    /// lib/patient-followup-projection.ts), with the same de-dup against
    /// already-created checkups the web does in FollowupSuggestions.tsx (hide a
    /// suggestion once a checkup with the same normalized title exists).
    var followupSuggestions: [FollowupSuggestion] {
        let existingTitles = Set(checkups.map { $0.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
        return PatientFollowupProjection.project(documentInsights)
            .filter { !existingTitles.contains($0.label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) }
    }

    /// Precompiles the existing "Nuovo controllo online" form from a follow-up
    /// suggestion (D13, ADR 0073 form_prefill_only): title/date/notes are filled
    /// in, provenance (excerpt + file name) goes into the notes the form already
    /// seals ENC on submit, source is marked ai_suggestion. NO auto-save: the
    /// form opens precompiled and the operator still has to tap "Salva
    /// controllo" from createCheckupForSelectedPatient(), same as the web
    /// (components/followup-suggestions.tsx openForm/confirm).
    func prefillNewCheckupFromFollowup(_ suggestion: FollowupSuggestion) {
        cancelEditingCheckup()
        newCheckupTitle = suggestion.label
        newCheckupDate = Date()
        newCheckupNotes = "\(suggestion.excerpt)\nSuggerito da \(suggestion.citation.fileName)"
        newCheckupStatus = .pending
        newCheckupSource = "ai_suggestion"
        activePatientSection = .clinical // reveal the existing form without submitting it.
        statusMessage = "Controllo precompilato dal follow-up: rivedi e salva per confermare."
    }

    var canLoadAttachments: Bool {
        selectedPatient != nil && sessionCookie != nil && pairedCredentials != nil && connectionState == .pairedOnline
    }

    var canUploadAttachment: Bool {
        canLoadAttachments && !isWorking
    }

    func loadSelectedPatientAttachments(reportStatus: Bool = true) async {
        #if DEBUG
        // The deterministic demo has no document binary fixtures. Keep the
        // selected patient bound to an explicit empty attachment set instead
        // of treating the intentionally offline demo as a failed paired load.
        if Self.isUITestSeeded {
            guard let patientId = selectedPatient?.id else { return }
            attachments = AppleFoundationDemoMode.isDemoDataset ? [AppleFoundationDemoMode.documentSummary(patientId: patientId)] : []
            attachmentsPatientId = patientId
            attachmentsLoadState = .loaded
            dismissAttachmentDetail()
            errorMessage = nil
            if reportStatus { statusMessage = attachments.isEmpty ? "Nessun documento caricato per questo paziente." : "Documento sintetico di esempio caricato." }
            return
        }
        #endif
        guard let patientId = selectedPatient?.id, let sessionCookie, let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            attachmentsLoadState = .unavailable("Documenti non ancora letti: apri una sessione paired online.")
            return
        }
        // Diary, Documents and the workspace can request the same list.
        // Coalesce only an in-flight read; explicit refresh still refetches.
        guard attachmentsLoadingPatientID != patientId || activeAttachmentsLoadID == nil else { return }
        let requestID = UUID()
        // This read must survive runTask's own exclusive-operation generation.
        // The request identity is invalidated on patient changes, including A → B → A.
        let scope = ambulatoryId.trimmedOrNil
        let requestedServerURL = serverURL
        let requestedTLSPin = tlsPin
        activeAttachmentsLoadID = requestID
        attachmentsLoadingPatientID = patientId
        attachmentsLoadState = .loading
        let isCurrent = {
            self.activeAttachmentsLoadID == requestID
                && self.selectedPatient?.id == patientId
                && self.pairedCredentials == credentials
                && self.sessionCookie == sessionCookie
                && self.ambulatoryId.trimmedOrNil == scope
                && self.serverURL == requestedServerURL
                && self.tlsPin == requestedTLSPin
        }
        defer {
            if activeAttachmentsLoadID == requestID {
                activeAttachmentsLoadID = nil
                attachmentsLoadingPatientID = nil
                if attachmentsLoadState == .loading {
                    attachmentsLoadState = .unavailable("Contesto cambiato: ricarica i documenti.")
                }
            }
        }
        await runTask({
            do {
                let fetchedAttachments = try await self.fetchDecryptedAttachments(
                    patientId: patientId,
                    credentials: credentials,
                    sessionCookie: sessionCookie,
                    ambulatoryId: scope
                )
                guard isCurrent() else { return }
                self.attachments = fetchedAttachments
                self.attachmentsPatientId = patientId
                self.attachmentsLoadState = .loaded
                self.dismissAttachmentDetail()
                if reportStatus {
                    self.statusMessage = self.attachments.isEmpty
                        ? "Nessun documento caricato per questo paziente."
                        : "\(self.attachments.count) documenti caricati."
                }
            } catch {
                if isCurrent() { self.attachmentsLoadState = .failed(error.localizedDescription) }
                throw error
            }
        }, canApplyFailure: isCurrent)
    }

    /// On-demand detail fetch (D1: the list route never returns `data`). Preview
    /// stays in memory: the decrypted data URL is decoded straight into PDFKit /
    /// UIImage-NSImage without ever writing the bytes to disk (D12).
    func openAttachmentDetail(_ summary: HomeBaseAttachmentSummary) async {
        guard let patientId = selectedPatient?.id, summary.patientId == patientId else { return }
        dismissAttachmentDetail()
        #if DEBUG
        if AppleFoundationDemoMode.isDemoDataset, summary.id == "demo-document" {
            selectedAttachmentDetail = AppleFoundationDemoMode.document(patientId: summary.patientId)
            return
        }
        #endif
        guard let sessionCookie, let credentials = pairedCredentials else { return }
        let request = attachmentPreviewRequest
        let scope = ambulatoryId.trimmedOrNil
        let feedback = visibleObservationFeedback
        await runTask({
            if let feedback { self.showObservationOutcome(feedback.outcome, isFailure: feedback.isFailure, otherError: nil) }
            let validate = self.patientReadValidator(patientId: patientId, credentials: credentials,
                sessionCookie: sessionCookie, ambulatoryId: scope)
            try validate()
            let detail = try await self.makeClient().fetchAttachment(
                patientId: patientId,
                attachmentId: summary.id,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: scope
            )
            try validate()
            guard self.attachmentPreviewRequest == request else { return }
            guard detail.patientId == patientId, detail.id == summary.id else { throw HomeBaseClientError.contract }
            self.selectedAttachmentDetail = ClinicalFieldCrypto.decryptAttachmentDetail(detail, masterKey: self.masterKey)
        }, canApplyFailure: { self.attachmentPreviewRequest == request }, showFailure: showDocumentError)
    }

    func dismissAttachmentDetail() {
        attachmentPreviewRequest = UUID()
        selectedAttachmentDetail = nil
        attachmentShareURL = nil
    }

    /// Writes the decrypted attachment to a temporary file for sharing: same
    /// posture as the existing W1 report/export flow (PatientReportDocument.swift,
    /// PatientReportPDFRenderer.render), not a new one (D12). nil `data` or a
    /// malformed data URL surfaces an honest error instead of silently sharing
    /// nothing.
    func prepareAttachmentShareFile() {
        guard let detail = selectedAttachmentDetail else { return }
        guard let dataURL = detail.data, let decoded = HomeBaseAttachmentDataURL.decode(dataURL) else {
            showDocumentError("Condivisione non disponibile: il documento decifrato non è leggibile.")
            return
        }
        do {
            attachmentShareURL = try HomeBaseAttachmentShareFile.write(
                bytes: decoded.bytes,
                suggestedName: Self.attachmentShareFileName(detail)
            )
        } catch {
            showDocumentError("Preparazione del file per la condivisione non riuscita: \(error.localizedDescription)")
        }
    }

    private static func attachmentShareFileName(_ detail: HomeBaseAttachmentDetail) -> String {
        let trimmed = detail.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "documento-\(detail.id)" : trimmed
    }

    /// Uploads a new attachment (D2/D12, ADR 0076 Classe A). `data` is a
    /// "data:<mime>;base64,<payload>" string, the exact wire shape the web
    /// writes (components/document-upload.tsx:179-193), so the decrypted payload
    /// on the host stays identical to what the web would have written. The wire
    /// precheck (D2) estimates the sealed payload size BEFORE encrypting and
    /// refuses with an honest message if the estimate exceeds the host limit;
    /// nothing is sent in that case. A successfully created attachment enters the
    /// OCR queue as `pending`/`paired_upload` server-side (D2): the refreshed list
    /// shows that state with the existing Italian label, not a new one.
    @discardableResult
    func uploadAttachmentForSelectedPatient(patientId: String, fileName: String, mimeType: String, rawData: Data,
                                            onAcknowledged: ((String) -> Void)? = nil) async -> PairedAttachmentUploadOutcome {
        guard selectedPatient?.id == patientId else {
            errorMessage = "Il paziente selezionato è cambiato: scegli di nuovo il documento."
            return .unconfirmed
        }
        guard canUploadAttachment else { return .unconfirmed }
        guard let sessionCookie, let credentials = pairedCredentials else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return .unconfirmed
        }
        let trimmedName = fileName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else {
            errorMessage = "Il documento non ha un nome file valido."
            return .unconfirmed
        }
        let precheck = HomeBaseAttachmentWirePrecheck.check(rawByteCount: rawData.count)
        guard !precheck.exceedsLimit else {
            errorMessage = precheck.message
            return .unconfirmed
        }
        // The precondition is the list on screen for this patient, captured before sealing, never reread here.
        guard attachmentsPatientId == patientId, attachmentsLoadState == .loaded else {
            errorMessage = "Elenco documenti non ancora letto: aggiornalo prima di caricare un documento."
            return .unconfirmed
        }
        let expectedCollection: [HomeBaseAttachmentCollectionEntry]?
        do { expectedCollection = try HomeBaseAttachmentCollectionPrecondition.expected(from: attachments) } catch {
            errorMessage = "Elenco documenti non verificabile: aggiornalo prima di caricare un documento."
            return .unconfirmed
        }
        let identity = clinicalWorkspaceConnection?.identity
        let capturedAmbulatoryId = ambulatoryId.trimmedOrNil
        var isCurrent: () -> Bool = { false }
        var acknowledged = false
        var refreshed = false
        var collectionChanged = false
        await runTask({
            let generation = self.workspaceGeneration
            isCurrent = {
                self.selectedPatient?.id == patientId && self.workspaceGeneration == generation
                    && self.clinicalWorkspaceConnection?.identity == identity
            }
            guard let masterKey = self.masterKey else { throw PairedCryptoError.keyUnavailable }
            let dataURL = HomeBaseAttachmentDataURL.encode(mimeType: mimeType, bytes: rawData)
            let payload = try ClinicalFieldCrypto.sealAttachmentCreatePayload(
                name: trimmedName,
                path: "uploads/\(trimmedName)",
                data: dataURL,
                type: mimeType,
                size: rawData.count,
                masterKey: masterKey
            ).expecting(expectedCollection)
            let bodyPrecheck = try HomeBaseAttachmentWirePrecheck.check(
                payload: payload,
                rawByteCount: rawData.count
            )
            guard !bodyPrecheck.exceedsLimit else {
                self.errorMessage = bodyPrecheck.message
                return
            }
            guard isCurrent(), !Task.isCancelled else {
                self.errorMessage = "Il paziente selezionato è cambiato: scegli di nuovo il documento."
                return
            }
            let created: HomeBaseCreatedResource
            do {
                created = try await self.makeClient().createAttachment(
                    patientId: patientId,
                    payload: payload,
                    credentials: credentials,
                    sessionCookie: sessionCookie,
                    ambulatoryId: capturedAmbulatoryId
                )
            } catch HomeBaseClientError.attachmentCollectionChanged {
                collectionChanged = true
                // A definite refusal: nothing was written. Reread so the next attempt reviews the current list.
                if isCurrent(), let fetched = try? await self.fetchDecryptedAttachments(
                    patientId: patientId, credentials: credentials,
                    sessionCookie: sessionCookie, ambulatoryId: capturedAmbulatoryId), isCurrent() {
                    self.attachments = fetched
                    self.attachmentsPatientId = patientId
                    self.attachmentsLoadState = .loaded
                }
                throw HomeBaseClientError.attachmentCollectionChanged
            }
            guard !created.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw HomeBaseClientError.contract
            }
            acknowledged = true
            guard isCurrent() else { return }
            onAcknowledged?(created.id)
            let fetchedAttachments = try await self.fetchDecryptedAttachments(
                patientId: patientId,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: capturedAmbulatoryId
            )
            guard isCurrent(), !Task.isCancelled else { return }
            self.attachments = fetchedAttachments
            self.attachmentsPatientId = patientId
            self.attachmentsLoadState = .loaded
            refreshed = true
            self.statusMessage = "Documento caricato: in coda per elaborazione sul computer."
        }, canApplyFailure: { isCurrent() })
        if collectionChanged { return .listChanged }
        return acknowledged ? (refreshed ? .uploaded : .uploadedNeedsRefresh) : .unconfirmed
    }

    private func invalidateAttachmentPatientState() {
        attachments = []
        attachmentsPatientId = nil
        activeAttachmentsLoadID = nil
        attachmentsLoadingPatientID = nil
        attachmentsLoadState = .idle
        newEntryAttachmentIds = []
        editEntryAttachmentIds = []
        editingEntryOriginalAttachmentIds = nil
        dismissAttachmentDetail()
        fseDocumentValidationResult = nil
        fseDocumentValidationTargetLabel = nil
    }

    // new-entry content is patient-bound PHI. Switching patients must
    // invalidate both pending/reviewed visit drafts and anything already
    // inserted into the composer before it can be saved under another patient.
    private func invalidatePatientBoundNewEntryState() {
        diaryResumeFailure = nil
        resumedDiaryFile = nil
        resumedDiaryDate = nil
        diaryCreateRetry = .init()
        mobileVisitDraft = nil
        newEntryTitle = ""
        newEntryType = .note
        newEntryEditorDocument = ClinicalRichTextEditorDocument()
        newEntryAttachmentIds = []
        newEntryVisitTranscript = ""
        newEntryVisitDraftResponse = nil
        newEntryVisitDraftPatientId = nil
        newEntryVisitDraftReviewed = false
        newEntryDraftId = UUID().uuidString
    }

    private func fetchDecryptedAttachments(
        patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?
    ) async throws -> [HomeBaseAttachmentSummary] {
        let validate = patientReadValidator(patientId: patientId, credentials: credentials,
            sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        let rows = try await makeClient().fetchAttachments(patientId: patientId, credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        return rows.map { ClinicalFieldCrypto.decryptAttachment($0, masterKey: masterKey) }
    }

    /// D15: single-record FSE validation for an already-loaded therapy or
    /// observation (validateFseDocument, client method and boundary already
    /// tested). This is unrelated to file previewability: "documento FSE" here
    /// names a therapy/observation record checked against one of the two
    /// profiles the boundary supports (lib/fse-validation.ts), the same two
    /// categories fetchFseValidatePatient already scans for the whole patient.
    func validateFseTherapy(_ therapy: HomeBaseTherapySummary) async {
        await validateFseDocument(
            profile: .therapyMedication,
            label: therapy.drugName,
            document: .object([
                "drugName": .string(therapy.drugName),
                "aic": therapy.aic.map(HomeBaseJSONValue.string) ?? .null,
                "atc": therapy.atc.map(HomeBaseJSONValue.string) ?? .null,
            ])
        )
    }

    func validateFseObservation(_ observation: HomeBaseObservationSummary) async {
        await validateFseDocument(
            profile: .observationVitals,
            label: observation.display,
            document: .object([
                "codeSystem": .string(observation.codeSystem),
                "code": .string(observation.code),
                "unitSystem": .string(observation.unitSystem),
                "unitCode": .string(observation.unitCode),
                "value": .string(observation.value),
            ])
        )
    }

    func dismissFseDocumentValidation() {
        fseDocumentValidationResult = nil
        fseDocumentValidationTargetLabel = nil
    }

    private func validateFseDocument(profile: PairedFseDocumentValidationProfile, label: String, document: HomeBaseJSONValue) async {
        guard let patientId = selectedPatient?.id, let sessionCookie, let credentials = pairedCredentials, connectionState == .pairedOnline else {
            errorMessage = "Apri prima un paziente con sessione paired online."
            return
        }
        let scope = ambulatoryId.trimmedOrNil
        await runTask {
            let validate = self.patientReadValidator(patientId: patientId, credentials: credentials,
                sessionCookie: sessionCookie, ambulatoryId: scope)
            try validate()
            let response = try await self.makeClient().validateFseDocument(
                payload: HomeBaseFseDocumentValidationPayload(profile: profile.rawValue, document: document),
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: scope
            )
            try validate()
            self.fseDocumentValidationResult = response
            self.fseDocumentValidationTargetLabel = label
            self.statusMessage = response.ok
                ? "Controllo locale superato (profilo \(response.profile)). Non equivale alla validazione del Fascicolo Sanitario."
                : "Controllo locale non superato: \(response.errors.count) errori, \(response.warnings.count) avvisi."
        }
    }

    func updatePatients() async {
        if !hasNewEntryDraft, mobileVisitDraft == nil { isDiaryComposerOpen = false }
        if connectionState == .pairedOnline, selectedPatient != nil || hasNavigationBlockingDraft {
            await refreshPatientData()
        } else {
            await loadPatients()
        }
    }

    func refreshPatientData() async {
        if connectionState == .pairedOnline, selectedPatient == nil, selectedPatientID != nil,
           !isWorking, navigationLoadRequestID == nil, !hasNavigationBlockingDraft {
            await loadPatients()
            return
        }
        errorMessage = nil
        guard !patientDataRefreshBlocked else {
            if connectionState == .pairedOnline, sessionCookie != nil {
                statusMessage = "Salva o chiudi la modifica in corso, poi aggiorna."
            }
            return
        }
        _ = await checkPatientData(.manual)
    }

    @discardableResult
    func checkNetworkRevisionOnForeground() async -> Bool {
        await HomeBasePatientsClient.withTimeLimit(seconds: 5) { await self.verifyForeground() }
    }

    private func verifyForeground() async -> Bool {
        switch await checkPatientData(.foreground) {
        case .unchanged, .refreshed, .revoked: return true
        case .failed: return false
        case .deferred, .unsupported, .interrupted: return await verifyPatientSession()
        }
    }

    func observePatientData() async {
        var delay = patientDataPollInterval
        while !Task.isCancelled {
            do { try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000)) } catch { return }
            let outcome = await checkPatientData(.automatic)
            delay = [.interrupted, .failed, .revoked].contains(outcome) ? min(delay * 2, patientDataMaxBackoff) : patientDataPollInterval
        }
    }

    func savePairing() async {
        guard pairedCredentials != nil else {
            errorMessage = "Inserisci le credenziali paired rilasciate dal Mac."
            return
        }
        errorMessage = nil
        do {
            _ = try HomeBaseConnectionConfiguration(serverURLString: serverURL, tlsPin: tlsPin).serverURL()
            try persistPairing()
            statusMessage = "Credenziali paired salvate sul dispositivo."
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func clearPairing() async {
        invalidateLoginGeneration()
        let operationID = beginExclusiveOperation()
        defer { finishExclusiveOperation(operationID) }
        errorMessage = nil
        do {
            try pairedStore.clear()
            serverURL = HomeBasePairedSettings.defaultServerURL
            tlsPin = ""
            pairedClientId = ""
            pairedClientToken = ""
            username = ""
            password = ""
            ambulatoryId = ""
            patients = []
            selectedPatient = nil
            selectedPatientID = nil
            entries = []
            entriesPatientId = nil
            therapies = []
            checkups = []
            observations = []
            patientReportURL = nil
            attachments = []
            dismissAttachmentDetail()
            fseDocumentValidationResult = nil
            fseDocumentValidationTargetLabel = nil
            newEntryTitle = ""
            newEntryType = .note
            newEntryEditorDocument = ClinicalRichTextEditorDocument()
            newEntryAttachmentIds = []
            newEntryVisitTranscript = ""
            newEntryVisitDraftResponse = nil
            newEntryVisitDraftPatientId = nil
            newEntryVisitDraftReviewed = false
            newEntryDraftId = UUID().uuidString
            cancelEditingEntry()
            resetNewTherapyForm()
            cancelEditingTherapy()
            resetNewCheckupForm()
            cancelEditingCheckup()
            resetNewObservationForm()
            cancelEditingObservation()
            connectionState = .notLoaded
            reconciliationLine = "Scritture online dopo accesso operatore. Nessuna coda offline."
            discoveryMessage = nil
            sessionCookie = nil
            masterKey = nil
            operatorIdentity = nil
            lastPatientReadAt = nil
            try cacheStore.clear()
            statusMessage = "Configurazione paired rimossa da questo dispositivo."
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    var hasPairing: Bool { pairedCredentials != nil }

    var pairedComputerName: String? {
        guard hasPairing,
              let host = URL(string: clinicalWorkspaceConnection?.serverURL ?? pairedStore.loadSettings().serverURL)?.host() else { return nil }
        return host.hasSuffix(".local") ? String(host.dropLast(6)) : host
    }

    var lastUpdateAt: Date? { cacheMetadata?.cachedAt ?? lastPatientReadAt }

    private var pairedCredentials: HomeBasePairedCredentials? {
        let clientId = pairedClientId.trimmingCharacters(in: .whitespacesAndNewlines)
        let clientToken = pairedClientToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clientId.isEmpty, !clientToken.isEmpty else { return nil }
        return HomeBasePairedCredentials(clientId: clientId, clientToken: clientToken)
    }

    private func beginLoginGeneration() -> UInt {
        invalidateLoginGeneration()
        return loginGeneration
    }

    private func invalidateLoginGeneration() {
        invalidateMobileVisitAuthority()
        loginGeneration &+= 1
        patientDataListBaseline = nil
        patientDataCardBaseline = nil
        patientDataRevisionUnsupported = nil
        if selectedPatient == nil { patientDataRefreshPending = false }
        patientDataRefreshID = nil
        isRefreshingPatientData = false
        patientListIncludesDeleted = false
        patientCSVImport?.invalidate()
        clinicalSessionInvalidations.send() // clear retained cross-patient models synchronously.
    }

    private func invalidateLoginIfChanged(_ oldValue: String, _ newValue: String) {
        guard oldValue != newValue else { return }
        mobileVisit?.lock()
        if sessionCookie != nil {
            // Remove transport authority before synchronous invalidation observers run.
            sessionCookie = nil
            clearOperatorSessionPresentation()
            return
        }
        discardCachedPatientPresentation()
        invalidateLoginGeneration()
    }

    // subscribers discard clinical projections on every context transition,
    // including A -> B -> A in one actor turn. No patient payload travels here.
    var clinicalSessionInvalidationEvents: AnyPublisher<Void, Never> {
        clinicalSessionInvalidations.eraseToAnyPublisher()
    }

    var clinicalWorkspaceInvalidations: AnyPublisher<Void, Never> {
        Publishers.Merge3(
            clinicalSessionInvalidations.eraseToAnyPublisher(),
            $connectionState.removeDuplicates().dropFirst().map { _ in () }.eraseToAnyPublisher(),
            $ambulatoryId.map { $0.trimmedOrNil }.removeDuplicates().dropFirst().map { _ in () }.eraseToAnyPublisher()
        ).eraseToAnyPublisher()
    }

    var clinicalWorkspaceConnection: ClinicalWorkspaceConnection? {
        guard connectionState == .pairedOnline else { return nil }
        return nativeOperatorConnection
    }

    // host configuration requires native login, not a patient-list read.
    // This carries transport identity only; ADR0135 authority is checked by the host.
    var nativeOperatorConnection: ClinicalWorkspaceConnection? {
        guard let sessionCookie, let credentials = pairedCredentials else { return nil }
        return ClinicalWorkspaceConnection(
            dataSource: makeClient(),
            credentials: credentials,
            sessionCookie: sessionCookie,
            ambulatoryId: ambulatoryId.trimmedOrNil,
            masterKey: masterKey,
            serverURL: serverURL, tlsPin: tlsPin, sessionGeneration: loginGeneration,
            revokeAfterReadFailure: { [weak self] identity, error in
                guard let self, case HomeBaseClientError.httpStatus(401, _) = error,
                      self.nativeOperatorConnection?.identity == identity else { return false }
                self.applyPatientLoadFailure(error)
                return true
            }
        )
    }

    private enum TherapyCatalogTarget {
        case newTherapy
        case editTherapy
    }

    private enum ObservationTerminologyTarget {
        case newCode
        case newUnit
        case editCode
        case editUnit

        var system: String {
            switch self {
            case .newCode, .editCode:
                return "LOINC"
            case .newUnit, .editUnit:
                return "UCUM"
            }
        }
    }

    private static let catalogSearchDebounceNanoseconds: UInt64 = 300_000_000

    private static let catalogMinimumQueryLength = 2

    private var catalogLookupContext: ClinicalWorkspaceReadRequest? {
        clinicalWorkspaceConnection?.readRequest
    }

    private func scheduleDrugCatalogSearch(target: TherapyCatalogTarget) {
        cancelDrugCatalogTask(target)
        guard isDrugCatalogAvailable else {
            setDrugCatalogResults([], target: target)
            setDrugCatalogLoading(false, target: target)
            return
        }
        let query = drugCatalogQuery(target)
        guard query.count >= Self.catalogMinimumQueryLength else {
            setDrugCatalogResults([], target: target)
            setDrugCatalogLoading(false, target: target)
            return
        }
        let task = Task { [weak self] in
            try? await Task.sleep(nanoseconds: Self.catalogSearchDebounceNanoseconds)
            guard !Task.isCancelled else { return }
            await self?.performDrugCatalogSearch(query: query, target: target)
        }
        switch target {
        case .newTherapy:
            newTherapyDrugCatalogTask = task
        case .editTherapy:
            editTherapyDrugCatalogTask = task
        }
    }

    private func performDrugCatalogSearch(query: String, target: TherapyCatalogTarget) async {
        guard drugCatalogQuery(target) == query,
              let context = catalogLookupContext else {
            setDrugCatalogResults([], target: target)
            setDrugCatalogLoading(false, target: target)
            return
        }
        setDrugCatalogLoading(true, target: target)
        defer { setDrugCatalogLoading(false, target: target) }
        do {
            let results = try await context.dataSource.searchDrugs(
                query: query,
                limit: HomeBaseCatalogSearchLimit.defaultMaximum,
                credentials: context.credentials,
                sessionCookie: context.sessionCookie,
                ambulatoryId: context.ambulatoryId
            )
            guard drugCatalogQuery(target) == query,
                  context.current(using: { clinicalWorkspaceConnection }) != nil else { return }
            setDrugCatalogResults(results, target: target)
            drugCatalogStatusMessage = nil
        } catch {
            guard let current = context.current(using: { clinicalWorkspaceConnection }),
                  !current.handleReadFailure(error), drugCatalogQuery(target) == query else { return }
            markDrugCatalogUnavailable()
        }
    }

    private func performExemptionCatalogSearch(query: String) async {
        guard newExemptionCode.trimmingCharacters(in: .whitespacesAndNewlines) == query,
              let context = catalogLookupContext else {
            exemptionCatalogResults = []
            isSearchingExemptionCatalog = false
            return
        }
        isSearchingExemptionCatalog = true
        defer { isSearchingExemptionCatalog = false }
        do {
            let results = try await context.dataSource.searchExemptions(
                query: query,
                limit: HomeBaseCatalogSearchLimit.defaultMaximum,
                credentials: context.credentials,
                sessionCookie: context.sessionCookie,
                ambulatoryId: context.ambulatoryId
            )
            guard newExemptionCode.trimmingCharacters(in: .whitespacesAndNewlines) == query,
                  context.current(using: { clinicalWorkspaceConnection }) != nil else { return }
            exemptionCatalogResults = results
            exemptionCatalogStatusMessage = nil
        } catch {
            guard let current = context.current(using: { clinicalWorkspaceConnection }),
                  !current.handleReadFailure(error), newExemptionCode.trimmingCharacters(in: .whitespacesAndNewlines) == query else { return }
            markExemptionCatalogUnavailable()
        }
    }

    private func scheduleObservationTerminologySearch(target: ObservationTerminologyTarget) {
        cancelObservationTerminologyTask(target)
        guard isTerminologySearchAvailable else {
            setObservationTerminologyResults([], target: target)
            setObservationTerminologyLoading(false, target: target)
            return
        }
        let query = observationTerminologyQuery(target)
        guard query.count >= 2 else {
            setObservationTerminologyResults([], target: target)
            setObservationTerminologyLoading(false, target: target)
            return
        }
        let task = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 300_000_000)
            guard !Task.isCancelled else { return }
            await self?.performObservationTerminologySearch(query: query, target: target)
        }
        setObservationTerminologyTask(task, target: target)
    }

    private func performObservationTerminologySearch(query: String, target: ObservationTerminologyTarget) async {
        guard observationTerminologyQuery(target) == query,
              let context = catalogLookupContext else {
            setObservationTerminologyResults([], target: target)
            setObservationTerminologyLoading(false, target: target)
            return
        }
        setObservationTerminologyLoading(true, target: target)
        defer { setObservationTerminologyLoading(false, target: target) }
        do {
            let results = try await context.dataSource.searchTerminology(
                system: target.system,
                query: query,
                limit: HomeBaseCatalogSearchLimit.defaultMaximum,
                credentials: context.credentials,
                sessionCookie: context.sessionCookie,
                ambulatoryId: context.ambulatoryId
            )
            guard observationTerminologyQuery(target) == query,
                  context.current(using: { clinicalWorkspaceConnection }) != nil else { return }
            setObservationTerminologyResults(results, target: target)
        } catch {
            guard let current = context.current(using: { clinicalWorkspaceConnection }),
                  !current.handleReadFailure(error), observationTerminologyQuery(target) == query else { return }
            markTerminologySearchUnavailable()
        }
    }

    private func drugCatalogQuery(_ target: TherapyCatalogTarget) -> String {
        let raw = target == .newTherapy ? newTherapyDrugName : editTherapyDrugName
        return raw.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func observationTerminologyQuery(_ target: ObservationTerminologyTarget) -> String {
        switch target {
        case .newCode:
            return newObservationCode.trimmingCharacters(in: .whitespacesAndNewlines)
        case .newUnit:
            return newObservationUnitCode.trimmingCharacters(in: .whitespacesAndNewlines)
        case .editCode:
            return editObservationCode.trimmingCharacters(in: .whitespacesAndNewlines)
        case .editUnit:
            return editObservationUnitCode.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    private func setDrugCatalogResults(_ results: [HomeBaseDrugSummary], target: TherapyCatalogTarget) {
        switch target {
        case .newTherapy:
            newTherapyDrugCatalogResults = results
        case .editTherapy:
            editTherapyDrugCatalogResults = results
        }
    }

    private func setDrugCatalogLoading(_ isLoading: Bool, target: TherapyCatalogTarget) {
        switch target {
        case .newTherapy:
            isSearchingNewTherapyDrugCatalog = isLoading
        case .editTherapy:
            isSearchingEditTherapyDrugCatalog = isLoading
        }
    }

    private func setObservationTerminologyResults(_ results: [HomeBaseTerminologyItem], target: ObservationTerminologyTarget) {
        switch target {
        case .newCode:
            newObservationCodeTerminologyResults = results
        case .newUnit:
            newObservationUnitTerminologyResults = results
        case .editCode:
            editObservationCodeTerminologyResults = results
        case .editUnit:
            editObservationUnitTerminologyResults = results
        }
    }

    private func setObservationTerminologyLoading(_ isLoading: Bool, target: ObservationTerminologyTarget) {
        switch target {
        case .newCode:
            isSearchingNewObservationCodeTerminology = isLoading
        case .newUnit:
            isSearchingNewObservationUnitTerminology = isLoading
        case .editCode:
            isSearchingEditObservationCodeTerminology = isLoading
        case .editUnit:
            isSearchingEditObservationUnitTerminology = isLoading
        }
    }

    private func cancelDrugCatalogTask(_ target: TherapyCatalogTarget) {
        switch target {
        case .newTherapy:
            newTherapyDrugCatalogTask?.cancel()
            newTherapyDrugCatalogTask = nil
        case .editTherapy:
            editTherapyDrugCatalogTask?.cancel()
            editTherapyDrugCatalogTask = nil
        }
    }

    private func setObservationTerminologyTask(_ task: Task<Void, Never>?, target: ObservationTerminologyTarget) {
        switch target {
        case .newCode:
            newObservationCodeTerminologyTask = task
        case .newUnit:
            newObservationUnitTerminologyTask = task
        case .editCode:
            editObservationCodeTerminologyTask = task
        case .editUnit:
            editObservationUnitTerminologyTask = task
        }
    }

    private func cancelObservationTerminologyTask(_ target: ObservationTerminologyTarget) {
        switch target {
        case .newCode:
            newObservationCodeTerminologyTask?.cancel()
            newObservationCodeTerminologyTask = nil
        case .newUnit:
            newObservationUnitTerminologyTask?.cancel()
            newObservationUnitTerminologyTask = nil
        case .editCode:
            editObservationCodeTerminologyTask?.cancel()
            editObservationCodeTerminologyTask = nil
        case .editUnit:
            editObservationUnitTerminologyTask?.cancel()
            editObservationUnitTerminologyTask = nil
        }
    }

    private func markDrugCatalogUnavailable() {
        isDrugCatalogAvailable = false
        newTherapyDrugCatalogResults = []
        editTherapyDrugCatalogResults = []
        isSearchingNewTherapyDrugCatalog = false
        isSearchingEditTherapyDrugCatalog = false
        drugCatalogStatusMessage = "Catalogo non disponibile, inserimento manuale"
    }

    private func markExemptionCatalogUnavailable() {
        isExemptionCatalogAvailable = false
        exemptionCatalogResults = []
        isSearchingExemptionCatalog = false
        exemptionCatalogStatusMessage = "Catalogo non disponibile, inserimento manuale"
    }

    private func markTerminologySearchUnavailable() {
        isTerminologySearchAvailable = false
        for target in [ObservationTerminologyTarget.newCode, .newUnit, .editCode, .editUnit] {
            setObservationTerminologyResults([], target: target)
            setObservationTerminologyLoading(false, target: target)
        }
    }

    private func resetNewTherapyDrugCatalogSearch(clearAvailability: Bool) {
        newTherapyDrugCatalogTask?.cancel()
        newTherapyDrugCatalogTask = nil
        newTherapyDrugCatalogResults = []
        isSearchingNewTherapyDrugCatalog = false
        if clearAvailability {
            isDrugCatalogAvailable = true
            drugCatalogStatusMessage = nil
        }
    }

    private func resetEditTherapyDrugCatalogSearch(clearAvailability: Bool) {
        editTherapyDrugCatalogTask?.cancel()
        editTherapyDrugCatalogTask = nil
        editTherapyDrugCatalogResults = []
        isSearchingEditTherapyDrugCatalog = false
        if clearAvailability {
            isDrugCatalogAvailable = true
            drugCatalogStatusMessage = nil
        }
    }

    private func resetExemptionCatalogSearch(clearAvailability: Bool) {
        exemptionCatalogTask?.cancel()
        exemptionCatalogTask = nil
        exemptionCatalogResults = []
        isSearchingExemptionCatalog = false
        if clearAvailability {
            isExemptionCatalogAvailable = true
            exemptionCatalogStatusMessage = nil
        }
    }

    private func resetObservationTerminologySearch(target: ObservationTerminologyTarget) {
        cancelObservationTerminologyTask(target)
        setObservationTerminologyResults([], target: target)
        setObservationTerminologyLoading(false, target: target)
    }

    private func resetCatalogAvailability() {
        resetNewTherapyDrugCatalogSearch(clearAvailability: true)
        resetEditTherapyDrugCatalogSearch(clearAvailability: true)
        resetExemptionCatalogSearch(clearAvailability: true)
        for target in [ObservationTerminologyTarget.newCode, .newUnit, .editCode, .editUnit] {
            resetObservationTerminologySearch(target: target)
        }
        isTerminologySearchAvailable = true
    }

    func makeClient() -> any HomeBasePatientsDataSource {
        if let dataSourceFactory {
            return dataSourceFactory(self)
        }
        return HomeBasePatientsClient(configuration: HomeBaseConnectionConfiguration(serverURLString: serverURL, tlsPin: tlsPin))
    }

    private func beginPatientLoad(
        patientID: String?, clearingWorkspace: Bool
    ) -> PatientLoadContext? {
        guard canChangePatientSelection,
              let sessionCookie,
              let credentials = pairedCredentials else { return nil }
        let context = PatientLoadContext(
            requestID: UUID(), patientID: patientID, workspaceGeneration: workspaceGeneration,
            sessionCookie: sessionCookie, credentials: credentials,
            ambulatoryID: ambulatoryId.trimmedOrNil, serverURL: serverURL, tlsPin: tlsPin,
            connectionState: connectionState, client: makeClient(), masterKey: masterKey)
        activePatientLoadRequestID = context.requestID
        if clearingWorkspace { clearSelectedPatientWorkspace(preservingSelectionID: patientID) }
        refreshWorkingState()
        return context
    }

    private func fetchPatientWorkspace(
        _ context: PatientLoadContext, isCurrent: () -> Bool
    ) async throws -> PatientWorkspacePayload {
        let client = context.client
        let credentials = context.credentials
        let cookie = context.sessionCookie
        let scope = context.ambulatoryID
        guard let patientID = context.patientID else { throw HomeBaseClientError.contract }
        func current<T>(_ result: T) throws -> T {
            guard isCurrent() else { throw CancellationError() }
            return result
        }
        guard isCurrent() else { throw CancellationError() }
        let detail = try current(await client.fetchPatient(
            id: patientID, credentials: credentials, sessionCookie: cookie, ambulatoryId: scope))
        let entries = try current(await client.fetchEntries(
            patientId: patientID, credentials: credentials, sessionCookie: cookie, ambulatoryId: scope))
            .map { ClinicalFieldCrypto.decryptEntry($0, masterKey: context.masterKey) }
        let therapies = try current(await client.fetchTherapies(
            patientId: patientID, credentials: credentials, sessionCookie: cookie, ambulatoryId: scope))
            .map { ClinicalFieldCrypto.decryptTherapy($0, masterKey: context.masterKey) }
        let checkups = try current(await client.fetchCheckups(
            patientId: patientID, credentials: credentials, sessionCookie: cookie, ambulatoryId: scope))
            .map { ClinicalFieldCrypto.decryptCheckup($0, masterKey: context.masterKey) }
        let observations = try current(await client.fetchObservations(
            patientId: patientID, credentials: credentials, sessionCookie: cookie, ambulatoryId: scope))
            .map { ClinicalFieldCrypto.decryptObservation($0, masterKey: context.masterKey) }
        let services = ServicePrescriptionFiltering.sorted(try current(await client.fetchServicePrescriptions(
            patientId: patientID, credentials: credentials, sessionCookie: cookie, ambulatoryId: scope))
            .map { ClinicalFieldCrypto.decryptServicePrescription($0, masterKey: context.masterKey) })
        let serviceItems = ServicePrescriptionFiltering.sortedItems(try current(await client.fetchServicePrescriptionItems(
            patientId: patientID, prescriptionId: nil, credentials: credentials, sessionCookie: cookie, ambulatoryId: scope))
            .map { ClinicalFieldCrypto.decryptServicePrescriptionItem($0, masterKey: context.masterKey) })
        let prosthetics = ProstheticPrescriptionFiltering.sorted(try current(await client.fetchProstheticPrescriptions(
            patientId: patientID, credentials: credentials, sessionCookie: cookie, ambulatoryId: scope))
            .map { ClinicalFieldCrypto.decryptProstheticPrescription($0, masterKey: context.masterKey) })
        return PatientWorkspacePayload(
            detail: detail, entries: entries, therapies: therapies, checkups: checkups,
            observations: observations, services: services, serviceItems: serviceItems,
            prosthetics: prosthetics)
    }


    private func publishPatientWorkspace(
        _ payload: PatientWorkspacePayload, context: PatientLoadContext
    ) {
        // Only a current, fully completed read can refresh the bounded encrypted profile.
        if let cacheContext = patientCacheContext, patientCacheStorageEnabled, !cacheReadsInvalidated {
            do { try cacheStore.savePatientDetail(payload.detail, context: cacheContext) }
            catch { errorMessage = "Profilo letto, ma cache locale non aggiornata: \(error.localizedDescription)" }
        }
        setSelectedPatient(payload.detail, masterKey: context.masterKey)
        entries = payload.entries
        entriesPatientId = payload.detail.id
        therapies = payload.therapies
        checkups = payload.checkups
        observations = payload.observations
        servicePrescriptions = payload.services
        servicePrescriptionItems = payload.serviceItems
        prostheticPrescriptions = payload.prosthetics
        if chartAwaitsPatientData { chartAwaitsPatientData = false }
        patientReportURL = nil
        patientFHIRExportURL = nil
        pendingFHIRWarningValidation = nil
    }

    private func canPublishPatientLoad(_ context: PatientLoadContext) -> Bool {
        guard activePatientLoadRequestID == context.requestID else { return false }
        let contextIsCurrent = selectedPatientID == context.patientID
            && workspaceGeneration == context.workspaceGeneration
            && sessionCookie == context.sessionCookie && pairedCredentials == context.credentials
            && ambulatoryId.trimmedOrNil == context.ambulatoryID
            && serverURL == context.serverURL && tlsPin == context.tlsPin
            && connectionState == context.connectionState
        guard contextIsCurrent else {
            finishCurrentPatientLoad()
            return false
        }
        return true
    }

    private func finishCurrentPatientLoad() {
        activePatientLoadRequestID = nil
        refreshWorkingState()
    }

    private func invalidatePatientLoadContext() {
        workspaceGeneration &+= 1
        patientCSVImport?.invalidate()
        activePatientLoadRequestID = nil
        refreshWorkingState()
    }

    private func beginExclusiveOperation() -> UUID {
        let operationID = UUID()
        exclusiveOperationIDs.insert(operationID)
        invalidatePatientLoadContext()
        return operationID
    }

    private func finishExclusiveOperation(_ operationID: UUID) {
        exclusiveOperationIDs.remove(operationID)
        refreshWorkingState()
    }

    private func refreshWorkingState() {
        canChangePatientSelection = exclusiveOperationIDs.isEmpty
        isWorking = activePatientLoadRequestID != nil || !exclusiveOperationIDs.isEmpty
    }

    private func applyPatientLoadFailure(_ error: Error) {
        if case HomeBaseClientError.httpStatus(let status, _) = error, status == 401 {
            clearOperatorSessionPresentation()
            statusMessage = "Sessione operatore scaduta. Accedi di nuovo per continuare."
        } else if case HomeBaseClientError.httpStatus(let status, _) = error, status == 403 {
            statusMessage = "Operazione non autorizzata nello scope paired corrente."
        }
        errorMessage = error.localizedDescription
    }

    private static func fhirTimestamp(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }

    // validate both before dispatch and after suspension. The epoch also
    // rejects a scope/patient switch away and back to the same identifiers.
    private func patientReadValidator(patientId: String, credentials: HomeBasePairedCredentials,
                                      sessionCookie: String, ambulatoryId: String?) -> () throws -> Void {
        let generation = loginGeneration
        let readGeneration = workspaceGeneration
        let server = serverURL
        let pin = tlsPin
        return {
            guard !Task.isCancelled, self.loginGeneration == generation,
                  self.workspaceGeneration == readGeneration,
                  self.selectedPatient?.id == patientId, self.sessionCookie == sessionCookie,
                  self.pairedCredentials == credentials, self.ambulatoryId.trimmedOrNil == ambulatoryId,
                  self.serverURL == server, self.tlsPin == pin, self.connectionState == .pairedOnline else {
                throw CancellationError()
            }
        }
    }

    // Fetch + decrypt the clinical sub-resources so their encrypted fields display
    // as plaintext. Same signature as the client methods, so call sites swap the
    // client call for these verbatim.
    private func fetchDecryptedEntries(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseEntrySummary] {
        let validate = patientReadValidator(patientId: patientId, credentials: credentials,
            sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        let rows = try await makeClient().fetchEntries(patientId: patientId, credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        return rows.map { ClinicalFieldCrypto.decryptEntry($0, masterKey: masterKey) }
    }

    private func fetchDecryptedTherapies(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseTherapySummary] {
        let validate = patientReadValidator(patientId: patientId, credentials: credentials,
            sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        let rows = try await makeClient().fetchTherapies(patientId: patientId, credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        return rows.map { ClinicalFieldCrypto.decryptTherapy($0, masterKey: masterKey) }
    }

    private func fetchDecryptedCheckups(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseCheckupSummary] {
        let validate = patientReadValidator(patientId: patientId, credentials: credentials,
            sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        let rows = try await makeClient().fetchCheckups(patientId: patientId, credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        return rows.map { ClinicalFieldCrypto.decryptCheckup($0, masterKey: masterKey) }
    }

    private func fetchDecryptedObservations(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseObservationSummary] {
        let validate = patientReadValidator(patientId: patientId, credentials: credentials,
            sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        let rows = try await makeClient().fetchObservations(patientId: patientId, credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        return rows.map { ClinicalFieldCrypto.decryptObservation($0, masterKey: masterKey) }
    }

    private func fetchServicePrescriptions(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseServicePrescriptionSummary] {
        let validate = patientReadValidator(patientId: patientId, credentials: credentials,
            sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        let rows = try await makeClient().fetchServicePrescriptions(
            patientId: patientId, credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        return ServicePrescriptionFiltering.sorted(rows.map { ClinicalFieldCrypto.decryptServicePrescription($0, masterKey: masterKey) })
    }

    private func fetchServicePrescriptionItems(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseServicePrescriptionItemSummary] {
        let validate = patientReadValidator(patientId: patientId, credentials: credentials,
            sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        let rows = try await makeClient().fetchServicePrescriptionItems(
            patientId: patientId, prescriptionId: nil,
            credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        return ServicePrescriptionFiltering.sortedItems(rows.map { ClinicalFieldCrypto.decryptServicePrescriptionItem($0, masterKey: masterKey) })
    }

    private func fetchProstheticPrescriptions(patientId: String, credentials: HomeBasePairedCredentials, sessionCookie: String, ambulatoryId: String?) async throws -> [HomeBaseProstheticPrescriptionSummary] {
        let validate = patientReadValidator(patientId: patientId, credentials: credentials,
            sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        let rows = try await makeClient().fetchProstheticPrescriptions(
            patientId: patientId, credentials: credentials, sessionCookie: sessionCookie, ambulatoryId: ambulatoryId)
        try validate()
        return ProstheticPrescriptionFiltering.sorted(rows.map { ClinicalFieldCrypto.decryptProstheticPrescription($0, masterKey: masterKey) })
    }

    func generatePatientReportPDF() {
        guard let detail = selectedPatient else {
            errorMessage = "Apri prima un paziente."
            return
        }
        do {
            let now = Date()
            let content = PatientReportDocument.build(
                patient: detail,
                entries: entries,
                therapies: therapies,
                checkups: checkups,
                observations: observations,
                generatedAt: now,
                referenceDate: now
            )
            patientReportURL = try PatientReportPDFRenderer.render(content)
            statusMessage = "Report PDF pronto per la condivisione."
        } catch {
            errorMessage = "Report PDF non generato: \(error.localizedDescription)"
        }
    }

    /// Prescrizione e voci cambiano stato con una sola richiesta e una sola
    /// transazione sul server (WUL-800): il server sposta le voci che erano nello
    /// stato della prescrizione e lascia com'è una voce portata altrove a parte.
    private func updateServicePrescriptionWithItems(
        _ prescription: HomeBaseServicePrescriptionSummary,
        status: PairedServicePrescriptionStatus,
        payload: ([HomeBaseServicePrescriptionCascadeItem]) -> HomeBaseServicePrescriptionUpdatePayload,
        successMessage: String
    ) async {
        guard canMutateServicePrescription(prescription),
              selectedPatient?.id == prescription.patientId,
              let sessionCookie,
              let credentials = pairedCredentials else { return }
        switch status {
        case .booked where !canBookServicePrescription(prescription): return
        case .performed where !canPerformServicePrescription(prescription): return
        case .reportReceived where !canReceiveReportServicePrescription(prescription): return
        case .cancelled where !canCancelServicePrescription(prescription): return
        default: break
        }
        let items = servicePrescriptionItems
            .filter { $0.prescriptionId == prescription.id }
            .map { HomeBaseServicePrescriptionCascadeItem(id: $0.id, version: $0.version) }
        let request = payload(items)
        await runTask {
            let acknowledgement = try await self.makeClient().updateServicePrescription(
                prescriptionId: prescription.id,
                payload: request,
                credentials: credentials,
                sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil
            )
            guard acknowledgement.success else { throw HomeBaseClientError.contract }
            self.servicePrescriptions = try await self.fetchServicePrescriptions(
                patientId: prescription.patientId, credentials: credentials, sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil)
            self.servicePrescriptionItems = try await self.fetchServicePrescriptionItems(
                patientId: prescription.patientId, credentials: credentials, sessionCookie: sessionCookie,
                ambulatoryId: self.ambulatoryId.trimmedOrNil)
            self.statusMessage = successMessage
        }
    }

    private var patientDataRevisionKey: PatientDataRevisionKey? {
        guard connectionState == .pairedOnline, let sessionCookie, let credentials = pairedCredentials else { return nil }
        return PatientDataRevisionKey(patientID: selectedPatientID, loginGeneration: loginGeneration,
            sessionCookie: sessionCookie, credentials: credentials, ambulatoryID: ambulatoryId.trimmedOrNil,
            serverURL: serverURL, tlsPin: tlsPin)
    }

    private var patientDataRefreshBlocked: Bool {
        activePatientLoadRequestID != nil || navigationLoadRequestID != nil || !exclusiveOperationIDs.isEmpty
            || pendingConflict != nil || hasNavigationBlockingDraft || isDiaryComposerOpen
            || hasMobileVisitBlockingComposer || patientCSVImport?.busy == true
            || (selectedPatientID != nil && selectedPatient?.id != selectedPatientID)
    }

    private func markPatientDataRefreshPending() {
        isMarkingPatientDataRefresh = true
        defer { isMarkingPatientDataRefresh = false }
        patientDataRefreshPending = true
    }

    private func verifyPatientSession() async -> Bool {
        for _ in 0..<2 {
            guard let key = patientDataRevisionKey?.list else { return true }
            let client = makeClient()
            do {
                var revision: String?
                if patientDataRevisionUnsupported != key {
                    revision = try await client.fetchPatientDataRevision(patientId: nil, credentials: key.credentials,
                        sessionCookie: key.sessionCookie, ambulatoryId: key.ambulatoryID)
                }
                if revision == nil {
                    _ = try await client.fetchPatients(credentials: key.credentials, sessionCookie: key.sessionCookie,
                        ambulatoryId: key.ambulatoryID, includeDiagnoses: false)
                }
                guard !Task.isCancelled else { return false }
                guard patientDataRevisionKey?.list == key else { continue }
                if revision == nil { patientDataRevisionUnsupported = key }
                markPatientDataRefreshPending()
                return true
            } catch {
                guard !Task.isCancelled else { return false }
                guard patientDataRevisionKey?.list == key else { continue }
                return revokePatientData(after: error)
            }
        }
        return false
    }

    private func revokePatientData(after error: Error) -> Bool {
        guard case HomeBaseClientError.httpStatus(let status, _) = error, status == 401 || status == 403 else { return false }
        patientDataRefreshID = nil
        isRefreshingPatientData = false
        invalidatePatientLoadContext()
        invalidateCacheAfterReadFailure(error)
        applyPatientLoadFailure(error)
        if status == 403 {
            patients = []
            clearSelectedPatientWorkspace()
        }
        return true
    }

    private func checkPatientData(_ trigger: PatientDataTrigger) async -> PatientDataCheck {
        let outcome = await readPatientData(trigger == .automatic && patientDataRefreshPending ? .foreground : trigger)
        switch outcome {
        case .unchanged, .refreshed: if patientDataRefreshPending { patientDataRefreshPending = false }
        case .interrupted: markPatientDataRefreshPending()
        default: break
        }
        return outcome
    }

    private func readPatientData(_ trigger: PatientDataTrigger) async -> PatientDataCheck {
        guard trigger == .manual || patientDataRefreshID == nil, !patientDataRefreshBlocked,
              let key = patientDataRevisionKey else { return .deferred }
        let unsupported = patientDataRevisionUnsupported == key.list
        if unsupported, trigger == .automatic { return .unsupported }
        let requestID = UUID()
        patientDataRefreshID = requestID
        if trigger == .manual { isRefreshingPatientData = true }
        defer {
            if patientDataRefreshID == requestID {
                patientDataRefreshID = nil
                if isRefreshingPatientData { isRefreshingPatientData = false }
            }
        }
        let generation = workspaceGeneration
        let client = makeClient()
        let masterKey = self.masterKey
        var macAnswered = false
        var cardGone = false
        let isCurrent = {
            !Task.isCancelled && self.patientDataRefreshID == requestID && self.workspaceGeneration == generation
                && self.patientDataRevisionKey == key && !self.patientDataRefreshBlocked
        }
        func signal(_ patientID: String?) async throws -> String? {
            let value = try await client.fetchPatientDataRevision(patientId: patientID, credentials: key.credentials,
                sessionCookie: key.sessionCookie, ambulatoryId: key.ambulatoryID)
            guard isCurrent() else { throw CancellationError() }
            macAnswered = value != nil
            return value
        }
        do {
            var listRevision: String?
            var cardRevision: String?
            var refreshesList = true
            if !unsupported {
                var first: String?
                do { first = try await signal(key.patientID) } catch HomeBaseClientError.httpStatus(let status, _)
                    where status == 404 && key.patientID != nil { cardGone = true }
                if first == nil && !cardGone {
                    patientDataRevisionUnsupported = key.list
                    if trigger == .automatic { return .unsupported }
                } else if key.patientID == nil {
                    listRevision = first
                    if trigger != .manual, patientDataListBaseline?.key == key.list,
                       patientDataListBaseline?.revision == first { return .unchanged }
                } else {
                    cardRevision = first
                    if trigger != .manual, let first, patientDataCardBaseline?.key == key,
                       patientDataCardBaseline?.revision == first { return .unchanged }
                    listRevision = try await signal(nil)
                    refreshesList = trigger == .manual || listRevision == nil || cardGone
                        || patientDataListBaseline?.key != key.list || patientDataListBaseline?.revision != listRevision
                }
            }
            var refreshedList: (raw: [HomeBasePatientSummary], decrypted: [HomeBasePatientSummary])?
            let includesDeleted = patientListIncludesDeleted
            if refreshesList {
                let raw = try await includesDeleted
                    ? client.fetchPatients(credentials: key.credentials, sessionCookie: key.sessionCookie,
                        ambulatoryId: key.ambulatoryID, includeDeleted: true)
                    : client.fetchPatients(credentials: key.credentials, sessionCookie: key.sessionCookie,
                        ambulatoryId: key.ambulatoryID, includeDiagnoses: true)
                guard isCurrent() else { return .deferred }
                refreshedList = (raw: raw, decrypted: raw.map { PatientFieldCrypto.decryptSummary($0, masterKey: masterKey) })
            }
            let cardID = refreshedList.map {
                Self.reconciledPatientSelectionID(key.patientID, in: $0.decrypted.filter { $0.deletedAt == nil })
            } ?? key.patientID
            let context = PatientLoadContext(
                requestID: requestID, patientID: cardID, workspaceGeneration: generation,
                sessionCookie: key.sessionCookie, credentials: key.credentials, ambulatoryID: key.ambulatoryID,
                serverURL: key.serverURL, tlsPin: key.tlsPin, connectionState: .pairedOnline,
                client: client, masterKey: masterKey)
            let workspace = cardID == nil ? nil : try await fetchPatientWorkspace(context, isCurrent: isCurrent)
            var refreshedAttachments: [HomeBaseAttachmentSummary]?
            if let cardID, attachmentsPatientId == cardID, attachmentsLoadState == .loaded {
                refreshedAttachments = try await fetchDecryptedAttachments(patientId: cardID, credentials: key.credentials,
                    sessionCookie: key.sessionCookie, ambulatoryId: key.ambulatoryID)
            }
            guard isCurrent() else { return .deferred }
            if let refreshedList {
                patients = refreshedList.decrypted
                if !includesDeleted { saveRefreshedPatientList(refreshedList.raw) }
            }
            if let workspace {
                publishPatientWorkspace(workspace, context: context)
                if let refreshedAttachments, attachmentsPatientId == cardID {
                    if let detail = selectedAttachmentDetail {
                        let previous = attachments.first { $0.id == detail.id && $0.patientId == detail.patientId }
                        let current = refreshedAttachments.first { $0.id == detail.id && $0.patientId == detail.patientId }
                        if previous?.currentness == nil || previous?.currentness != current?.currentness {
                            dismissAttachmentDetail()
                        }
                    }
                    attachments = refreshedAttachments
                }
            } else if key.patientID != nil {
                clearSelectedPatientWorkspace()
            }
            patientDataListBaseline = listRevision.map { (key: key.list, revision: $0) }
            patientDataCardBaseline = workspace == nil ? nil : cardRevision.map { (key: key, revision: $0) }
            lastPatientReadAt = Date()
            statusMessage = trigger == .manual ? "Dati aggiornati." : "Dati aggiornati dal computer."
            return .refreshed
        } catch {
            guard !(error is CancellationError), patientDataRefreshID == requestID,
                  workspaceGeneration == generation, patientDataRevisionKey == key else { return .deferred }
            if revokePatientData(after: error) { return .revoked }
            if trigger == .manual { errorMessage = error.localizedDescription }
            return macAnswered && !cardGone ? .interrupted : .failed
        }
    }

    private func saveRefreshedPatientList(_ summaries: [HomeBasePatientSummary]) {
        guard let cacheContext = patientCacheContext, patientCacheStorageEnabled else { return }
        do {
            try cacheStore.savePatientList(summaries, context: cacheContext)
            cacheReadsInvalidated = false
        } catch {
            errorMessage = "Pazienti aggiornati, ma il salvataggio locale non è riuscito: \(error.localizedDescription)"
        }
    }

    private func applyLaunchOverrides(_ launchOverrides: AppleFoundationLaunchOverrides) {
        if let serverURL = launchOverrides.serverURL {
            self.serverURL = serverURL
        }
        if let tlsPin = launchOverrides.tlsPin {
            self.tlsPin = tlsPin
        }
        if let pairedClientId = launchOverrides.pairedClientId {
            self.pairedClientId = pairedClientId
        }
        if let pairedClientToken = launchOverrides.pairedClientToken {
            self.pairedClientToken = pairedClientToken
        }
        if let username = launchOverrides.username {
            self.username = username
        }
        if let password = launchOverrides.password {
            self.password = password
        }
        if let ambulatoryId = launchOverrides.ambulatoryId {
            self.ambulatoryId = ambulatoryId
        }
    }

    private func persistPairing() throws {
        #if DEBUG
        // A scratch pairing must not be written into the Keychain: it would
        // overwrite a real one, and the write itself raises the authorization
        // panel this mode exists to avoid. Skipping it is also honest — a demo
        // pairing is not something to remember.
        if AppleFoundationDemoMode.skipsStoredPairing { return }
        #endif
        try pairedStore.save(
            settings: HomeBasePairedSettings(
                serverURL: serverURL,
                tlsPin: tlsPin,
                pairedClientId: pairedClientId,
                username: username,
                ambulatoryId: ambulatoryId
            ),
            pairedClientToken: pairedClientToken
        )
    }

    private var patientCacheStorageEnabled: Bool {
        #if DEBUG
        if AppleFoundationDemoMode.skipsStoredPairing { return false }
        #endif
        return true
    }

    private var patientCacheContext: HomeBasePatientCacheContext? {
        guard patientCacheStorageEnabled, masterKey != nil, let operatorIdentity,
              let sessionCookie, let credentials = pairedCredentials else { return nil }
        return HomeBasePatientCacheContext(serverURL: serverURL, ambulatoryId: ambulatoryId.trimmedOrNil,
            tlsPin: tlsPin, credentials: credentials, operatorId: operatorIdentity.userId, sessionCookie: sessionCookie)
    }

    static func permitsCacheFallback(for error: Error) -> Bool {
        switch error {
        case HomeBaseClientError.transport(.unreachable), HomeBaseClientError.transport(.timeout): return true
        default: return false
        }
    }

    private func invalidateCacheAfterReadFailure(_ error: Error) {
        if Self.permitsCacheFallback(for: error) {
            discardCachedPatientPresentation()
            clearSelectedPatientWorkspace()
            patients = []
            connectionState = .pairedOfflineDegraded
            return
        }
        cacheReadsInvalidated = true
        discardCachedPatientPresentation()
        // Revocation, trust or contract failures must not revive an earlier grant on the next retry.
        if patientCacheStorageEnabled { try? cacheStore.clear() }
    }

    private func discardCachedPatientPresentation() {
        cacheExpiryTask?.cancel()
        cacheExpiryTask = nil
        if displayedCacheContext != nil {
            patients = []
            clearSelectedPatientWorkspace()
        }
        displayedCacheContext = nil
        cacheMetadata = nil
        cachedProfileMetadata = nil
        cachedPatientProfile = nil
    }

    @discardableResult
    private func restoreCachedPatientList(markOffline: Bool = false) -> Bool {
        guard !cacheReadsInvalidated, let context = patientCacheContext else { return false }
        do {
            guard let snapshot = try cacheStore.loadPatientList(context: context) else { return false }
            let selection = selectedPatientID
            clearSelectedPatientWorkspace()
            displayedCacheContext = context
            cacheMetadata = snapshot.metadata
            patients = snapshot.patients.map { PatientFieldCrypto.decryptSummary($0, masterKey: masterKey) }
            selectedPatientID = Self.reconciledPatientSelectionID(selection, in: patients)
            connectionState = markOffline ? .pairedOfflineDegraded : .cached
            statusMessage = markOffline ? "Computer non raggiungibile. Copia locale in sola lettura." : "Copia locale in sola lettura."
            reconciliationLine = snapshot.metadata.reviewLine
            scheduleCacheExpiry()
            return true
        } catch {
            errorMessage = "Cache locale non leggibile: \(error.localizedDescription)"
            return false
        }
    }

    private func restoreCachedPatientProfile(patientID: String) {
        clearSelectedPatientWorkspace(preservingSelectionID: patientID)
        errorMessage = nil
        guard !cacheReadsInvalidated, let context = patientCacheContext, context == displayedCacheContext else {
            discardCachedPatientPresentation()
            return
        }
        do {
            // Re-read TTL and membership on every selection; the displayed list is not a grant.
            guard let list = try cacheStore.loadPatientList(context: context) else { return }
            cacheMetadata = list.metadata
            if list.metadata.isStale {
                patients = []
                selectedPatientID = nil
                reconciliationLine = list.metadata.reviewLine
                return
            }
            guard list.patients.contains(where: { $0.id == patientID }),
                  let profile = try cacheStore.loadPatientDetail(patientID: patientID, context: context) else {
                statusMessage = "Profilo non disponibile nella cache. Ricollega il computer per aprirlo."
                return
            }
            cachedProfileMetadata = profile.metadata
            if let raw = profile.patient {
                let fields = [("Allergie", raw.allergies), ("Indirizzo", raw.address), ("Telefono", raw.phone), ("Caregiver", raw.caregiver),
                    ("Diagnosi", raw.diagnoses), ("Esenzioni", raw.exemptions), ("Note", raw.notes)]
                cachedProfileLockedFields = Set(fields.compactMap { label, value in
                    PatientFieldCrypto.isLocked(value, masterKey: masterKey) ? label : nil
                })
            }
            cachedPatientProfile = profile.patient.map { PatientFieldCrypto.decryptDetail($0, masterKey: masterKey) }
            reconciliationLine = profile.metadata.reviewLine
            statusMessage = profile.patient == nil
                ? "Profilo locale scaduto. Ricollega il computer."
                : "Profilo da cache, sola lettura. Le altre sezioni richiedono il computer collegato."
            scheduleCacheExpiry()
        } catch {
            errorMessage = "Profilo locale non leggibile: \(error.localizedDescription)"
        }
    }

    func refreshOfflineCacheIfNeeded() {
        guard let displayedCacheContext else { return }
        guard displayedCacheContext == patientCacheContext else {
            discardCachedPatientPresentation()
            return
        }
        let profileID = cachedPatientProfile?.id ?? selectedPatientID
        guard restoreCachedPatientList(markOffline: connectionState == .pairedOfflineDegraded) else {
            discardCachedPatientPresentation()
            return
        }
        if let profileID, cacheMetadata?.isStale == false { restoreCachedPatientProfile(patientID: profileID) }
    }

    private func scheduleCacheExpiry() {
        cacheExpiryTask?.cancel()
        let expiries = [cacheMetadata, cachedProfileMetadata].compactMap { $0 }.filter { !$0.isStale }.map(\.expiresAt)
        guard let expiry = expiries.min() else { return }
        let delay = max(1, expiry.timeIntervalSinceNow)
        cacheExpiryTask = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000)) }
            catch { return }
            self?.refreshOfflineCacheIfNeeded()
        }
    }

    static func reconciledPatientSelectionID(
        _ currentID: String?,
        in patients: [HomeBasePatientSummary]
    ) -> String? {
        guard let currentID, patients.contains(where: { $0.id == currentID }) else {
            return nil
        }
        return currentID
    }

    @discardableResult
    private func reconcilePatientSelection(
        _ currentID: String?, in patients: [HomeBasePatientSummary],
        invalidatingWorkspace: Bool = true
    ) -> String? {
        let reconciledID = Self.reconciledPatientSelectionID(currentID, in: patients)
        guard let reconciledID else {
            if currentID != nil {
                clearSelectedPatientWorkspace()
            }
            return nil
        }

        selectedPatientID = reconciledID
        if invalidatingWorkspace { clearSelectedPatientWorkspace(preservingSelectionID: reconciledID) }
        return reconciledID
    }

    private func clearSelectedPatientWorkspace(preservingSelectionID: String? = nil) {
        if preservingSelectionID == nil { isDiaryComposerOpen = false }
        // A refresh of the same chart keeps its section; a new context does not.
        if selectedPatientID != preservingSelectionID {
            resetNewPatientClinicalForms()
            patientCSVImport?.invalidate()
            activePatientSection = .overview
        }
        cachedPatientProfile = nil
        cachedProfileLockedFields = []
        cachedProfileMetadata = nil
        let needsDirectPatientStateInvalidation = selectedPatient == nil
        selectedPatient = nil
        selectedPatientID = preservingSelectionID
        if needsDirectPatientStateInvalidation {
            invalidateAttachmentPatientState()
            invalidatePatientBoundNewEntryState()
        }
        entries = []
        entriesPatientId = nil
        therapies = []
        checkups = []
        observations = []
        patientReportURL = nil
        servicePrescriptions = []
        servicePrescriptionItems = []
        prostheticPrescriptions = []
        patientFHIRExportURL = nil
        pendingFHIRWarningValidation = nil
        cancelEditingEntry()
        cancelEditingTherapy()
        cancelEditingCheckup()
        cancelEditingObservation()
    }

    private func runTask(
        _ operation: @escaping () async throws -> Void,
        canApplyFailure: @escaping () -> Bool = { true },
        outlivesOtherOperations: @escaping () -> Bool = { false },
        showFailure: ((String) -> Void)? = nil
    ) async {
        let operationID = beginExclusiveOperation()
        let generation = loginGeneration
        let readGeneration = workspaceGeneration
        errorMessage = nil
        pendingConflict = nil
        defer { finishExclusiveOperation(operationID) }
        do {
            try await operation()
        } catch {
            // old-session/scope failures cannot replace a lock or a new login.
            guard !(error is CancellationError), loginGeneration == generation,
                  workspaceGeneration == readGeneration || outlivesOtherOperations(), canApplyFailure() else { return }
            if case HomeBaseClientError.httpStatus(let status, _) = error,
               status == 401 {
                applyPatientLoadFailure(error) // reuse synchronous revocation and its error copy.
                return
            } else if case HomeBaseClientError.versionConflict(let payload) = error {
                // Typed 409: surface the structured conflict so the reconciliation
                // banner can show expected-vs-current and offer a reload.
                pendingConflict = payload
                statusMessage = error.localizedDescription
                errorMessage = nil
                return
            } else if case HomeBaseClientError.pinChangeConflict = error {
                statusMessage = error.localizedDescription
                errorMessage = nil
                return
            }
            let refusal = error as? VisitDraftRefusal
            let message = refusal?.rawValue ?? error.localizedDescription
            if let showFailure { showFailure(message) } else { errorMessage = message }
            if case HomeBaseClientError.httpStatus(403, _) = error {
                statusMessage = "Operazione non autorizzata nello scope paired corrente."
            }
            showingVisitDraftRefusal = refusal != nil
        }
    }

    private func applyPatientReloadFailure(_ error: Error) {
        if case HomeBaseClientError.versionConflict(let payload) = error {
            pendingConflict = payload
            statusMessage = error.localizedDescription
            errorMessage = nil
        } else if case HomeBaseClientError.pinChangeConflict = error {
            statusMessage = error.localizedDescription
            errorMessage = nil
        } else {
            applyPatientLoadFailure(error)
        }
    }

    private func resetNewPatientClinicalForms() {
        resetNewTherapyForm()
        resetNewCheckupForm()
        resetNewObservationForm()
        resetNewServicePrescriptionForm()
        resetNewProstheticPrescriptionForm()
    }

    private func resetNewTherapyForm() {
        therapyCreateRetry = .init()
        newTherapyDrugName = ""
        newTherapyAIC = ""
        newTherapyATC = ""
        newTherapyActivePrinciple = ""
        newTherapyDosage = ""
        newTherapyMotivation = ""
        newTherapyStatus = .active
        newTherapyStartDate = Date()
        newTherapyHasEndDate = false
        newTherapyEndDate = Date()
        newTherapyDiagnosisCode = ""
        markNavigationDatesClean(.therapy)
        resetNewTherapyDrugCatalogSearch(clearAvailability: false)
    }

    private func resetNewCheckupForm() {
        newCheckupTitle = ""
        newCheckupNotes = ""
        newCheckupStatus = .pending
        newCheckupDate = Date()
        newCheckupSource = "manual"
        markNavigationDatesClean(.checkup)
    }

    private func resetNewObservationForm() {
        observationDraft = ObservationDraft()
        newObservationDisplay = ""
        newObservationCode = ""
        newObservationValue = ""
        newObservationUnitCode = ""
        newObservationNotes = ""
        newObservationObservedAt = Date()
        markNavigationDatesClean(.observation)
        resetObservationTerminologySearch(target: .newCode)
        resetObservationTerminologySearch(target: .newUnit)
    }

    private func resetNewServicePrescriptionForm() {
        serviceCreateRetry = .init()
        newServicePrescribedAt = Date()
        newServiceStatus = .prescribed
        newServiceCategory = .visit
        newServicePriority = .routine
        newServiceCodeSystem = "NTR"
        newServiceCode = ""
        newServiceName = ""
        newServiceClinicalQuestion = ""
        newServiceProvider = ""
        newServiceHasScheduledAt = false
        newServiceScheduledAt = Date()
        newServiceHasPerformedAt = false
        newServicePerformedAt = Date()
        newServiceHasReportReceivedAt = false
        newServiceReportReceivedAt = Date()
        newServiceOutcomeNote = ""
        newServiceRequestReference = ""
        newServiceSource = .manual
        newServiceDocumentRefs = ""
        newServiceNotes = ""
        newServiceItemsText = ""
        markNavigationDatesClean(.service)
    }

    private func resetNewProstheticPrescriptionForm() {
        newProstheticPrescribedAt = Date()
        newProstheticStatus = .prescribed
        newProstheticCategory = .standard
        newProstheticISOCode = ""
        newProstheticDescription = ""
        newProstheticMeasures = ""
        newProstheticClinicalReason = ""
        newProstheticRegionalPrescriptionId = ""
        newProstheticSupplier = ""
        newProstheticHasCollaudoAt = false
        newProstheticCollaudoAt = Date()
        newProstheticCollaudoOutcome = ""
        newProstheticSource = .manual
        newProstheticDocumentRefs = ""
        newProstheticNotes = ""
        markNavigationDatesClean(.prosthetic)
    }

    private func invalidateMobileVisitAuthority() {
        mobileVisit?.invalidateAuthority()
        clearMobileVisitComposer()
    }

    func clearMobileVisitComposer() {
        guard mobileVisitDraft != nil else { return }
        invalidatePatientBoundNewEntryState()
    }

    func mobileVisitReader() throws -> MobileVisitOnlineAdapter {
        guard sessionCookie == nil || ambulatoryId.trimmedOrNil != nil else { throw MobileVisitError.missingAmbulatory }
        guard let connection = nativeOperatorConnection, let key = connection.masterKey,
              let operatorID = operatorIdentity?.userId, let scope = connection.ambulatoryId,
              connectionState == .pairedOnline else { throw MobileVisitError.denied }
        let identity = connection.identity
        return MobileVisitOnlineAdapter(configuration: .init(serverURLString: serverURL, tlsPin: tlsPin),
            credentials: connection.credentials, sessionCookie: connection.sessionCookie, operatorID: operatorID,
            scopeID: scope, masterKey: key, isCurrent: { [weak self] in
                self?.nativeOperatorConnection?.identity == identity && self?.operatorIdentity?.userId == operatorID
            }, clientFactory: mobileVisitClientFactory, readFailed: { [weak self] error in
                guard let current = self?.nativeOperatorConnection, current.identity == identity else { return }
                _ = current.handleReadFailure(error)
            })
    }

    func cancelMobileVisitAuthentication() { clearOperatorSessionPresentation() }

    func retireMobileVisitAuthentication() {
        authenticatesMobileVisit = false
        invalidateLoginGeneration()
        password = ""
    }

    private var mobileVisitComposerIsEmpty: Bool {
        newEntryTitle.isEmpty && newEntryType == .note && newEntryDocumentIsClear
            && newEntryAttachmentIds.isEmpty && newEntryVisitTranscript.isEmpty
            && newEntryVisitDraftResponse == nil && !newEntryVisitDraftReviewed && !isEditingEntry
    }

    private var hasMobileVisitBlockingComposer: Bool {
        hasNavigationBlockingDraft || !mobileVisitComposerIsEmpty || mobileVisitDraft != nil
    }

    func requireMobileVisitReviewAvailability() throws {
        guard !hasMobileVisitBlockingComposer, !isWorking else { throw MobileVisitError.occupied }
    }

    func authenticateMobileVisit() async throws {
        defer { password = "" }
        try requireMobileVisitReviewAvailability()
        let target = [serverURL, tlsPin, pairedClientId, pairedClientToken, ambulatoryId]
        let generation = loginGeneration &+ 1
        authenticatesMobileVisit = true
        let authenticated = await login(protectingMobileVisitComposer: true)
        authenticatesMobileVisit = false
        try requireMobileVisitReviewAvailability()
        guard authenticated, loginGeneration == generation, target == [serverURL, tlsPin, pairedClientId, pairedClientToken, ambulatoryId],
              sessionCookie != nil, masterKey != nil, connectionState == .pairedOnline else { throw MobileVisitError.denied }
    }

    func selectMobileVisitPatient(
        _ context: MobileVisitContext, isCurrent: @escaping @MainActor () -> Bool = { true }
    ) async throws {
        try requireMobileVisitReviewAvailability()
        try await selectMobileVisitPatient(id: context.patientID, isCurrent: isCurrent)
        guard isCurrent(), !Task.isCancelled, mobileVisitContextIsCurrent(context) else {
            throw MobileVisitError.invalidContext
        }
    }

    func selectMobileVisitPatient(id: String, isCurrent: @escaping @MainActor () -> Bool) async throws {
        guard isCurrent(), !Task.isCancelled,
              patients.contains(where: { $0.id == id && $0.deletedAt == nil }) else {
            throw MobileVisitError.invalidContext
        }
        if selectedPatientID == id, selectedPatient?.id == id { return }
        let result = await openNavigationPatient(id: id, section: .overview, isCurrent: isCurrent)
        switch result {
        case .opened: return
        case .blocked: throw MobileVisitError.occupied
        default: throw MobileVisitError.invalidContext
        }
    }

    private func mobileVisitContextIsCurrent(_ context: MobileVisitContext) -> Bool {
        guard let credentials = pairedCredentials else { return false }
        let configuration = HomeBaseConnectionConfiguration(serverURLString: serverURL, tlsPin: tlsPin)
        return context.isValid && (try? configuration.serverURL()) != nil && context.tlsPin == configuration.normalizedTLSPin
            && context.pairedClientID == credentials.clientId
            && context.pairedTokenDigest == Data(SHA256.hash(data: Data(credentials.clientToken.utf8)))
            && context.operatorID == operatorIdentity?.userId && context.scopeID == ambulatoryId.trimmedOrNil
            && context.patientID == selectedPatient?.id && connectionState == .pairedOnline && masterKey != nil && sessionCookie != nil
    }

    func importMobileVisit(_ request: MobileVisitImport) throws {
        guard mobileVisitContextIsCurrent(request.context), permitsCapability(NetworkCapabilityKey.writeClinicalDiary) else {
            throw MobileVisitError.invalidContext
        }
        guard mobileVisitComposerIsEmpty, mobileVisitDraft == nil, !isWorking else {
            throw MobileVisitError.occupied
        }
        newEntryDraftId = request.entryID
        mobileVisitDraft = request
        newEntryTitle = "Appunto visita"
        newEntryType = .note
        newEntryEditorDocument = ClinicalRichTextEditorDocument(blocks: [
            ClinicalRichTextEditorBlock(kind: .paragraph, span: ClinicalRichTextTextRun(text: request.text))
        ])
        activePatientSection = .diary
        statusMessage = "Appunto importato nel diario. Rivedi la bozza prima di registrarla."
    }

    func reconcileMobileVisit(
        _ binding: MobileVisitImport, isCurrent requestIsCurrent: @escaping @MainActor () -> Bool = { true }
    ) async throws {
        guard requestIsCurrent(), !Task.isCancelled, mobileVisitContextIsCurrent(binding.context), let cookie = sessionCookie, let credentials = pairedCredentials,
              let vault = mobileVisit?.vault else { throw MobileVisitError.invalidContext }
        let isCurrent = diaryWriteCurrentness(patientID: binding.context.patientID, cookie: cookie, credentials: credentials)
        do {
            let entry = try await makeClient().fetchEntry(patientId: binding.context.patientID, entryId: binding.entryID,
                credentials: credentials, sessionCookie: cookie, ambulatoryId: binding.context.scopeID)
            guard requestIsCurrent(), !Task.isCancelled, isCurrent() else { throw MobileVisitError.invalidContext }
            let frozen = try vault.registration(for: binding)
            let unchanged = frozen.payload.flatMap { try? self.mobileVisitComposer(from: $0) }
                .map { self.mobileVisitComposerMatches($0, binding: binding) } == true
            try vault.confirm(binding, entry: entry)
            if mobileVisitDraft?.entryID == binding.entryID {
                if unchanged { invalidatePatientBoundNewEntryState() }
                else {
                    mobileVisitDraft = nil
                    newEntryDraftId = UUID().uuidString
                    statusMessage = "Voce confermata. Le modifiche successive restano in una bozza non registrata."
                }
            }
        } catch HomeBaseClientError.httpStatus(404, _) {
            guard requestIsCurrent(), !Task.isCancelled, isCurrent() else { throw MobileVisitError.invalidContext }
            let frozen = try vault.registration(for: binding)
            guard let payload = frozen.payload else { throw MobileVisitError.corrupt }
            let restored = try mobileVisitComposer(from: payload)
            let text = restored.document.blocks.map { block in
                block.runs.map(ClinicalInlineEditing.plainText) ?? block.preservedPreviewText ?? ""
            }.joined(separator: "\n")
            guard !PatientFieldCrypto.isLockedPlaceholder(restored.title),
                  !PatientFieldCrypto.isLockedPlaceholder(text) else { throw MobileVisitError.corrupt }
            guard !isWorking, (mobileVisitComposerIsEmpty && mobileVisitDraft == nil)
                    || mobileVisitComposerMatches(restored, binding: binding) else { throw MobileVisitError.occupied }
            try vault.allowExplicitRetry(binding)
            newEntryDraftId = binding.entryID
            mobileVisitDraft = binding
            newEntryTitle = restored.title
            newEntryType = restored.type
            newEntryEditorDocument = restored.document
            newEntryAttachmentIds = restored.attachmentIDs
            activePatientSection = .diary
            statusMessage = "Esito riletto: nessuna voce corrispondente. Registra può riprovare la stessa registrazione; nessun invio automatico."
        }
    }

    private func mobileVisitComposer(from payload: MobileVisitEntryPayload) throws -> NewDiarySnapshot {
        guard let key = masterKey, let type = PairedDiaryEntryType(rawValue: payload.type),
              payload.setting == nil, payload.metadata == nil else { throw MobileVisitError.corrupt }
        func decrypt(_ field: String) throws -> String {
            guard let plaintext = CryptoService.decryptField(field, masterKey: key) else { throw MobileVisitError.corrupt }
            return plaintext
        }
        let content = try decrypt(payload.content)
        let title = try payload.title.map(decrypt).map { CryptoService.jsonDecodeString($0) ?? $0 } ?? ""
        let attachments = try payload.attachments.map { field -> Set<String> in
            let plaintext = try decrypt(field)
            guard let data = plaintext.data(using: .utf8), let ids = try? JSONDecoder().decode([String].self, from: data) else {
                throw MobileVisitError.corrupt
            }
            return Set(ids)
        } ?? []
        return .init(title: title, type: type, document: .load(html: CryptoService.jsonDecodeString(content) ?? content),
                     attachmentIDs: attachments)
    }

    private func mobileVisitComposerMatches(_ snapshot: NewDiarySnapshot, binding: MobileVisitImport) -> Bool {
        mobileVisitDraft?.entryID == binding.entryID && newEntryDraftId == binding.entryID
            && newEntryTitle == snapshot.title && newEntryType == snapshot.type
            && newEntryEditorDocument.renderedHTML == snapshot.document.renderedHTML
            && newEntryAttachmentIds == snapshot.attachmentIDs && newEntryVisitTranscript.isEmpty
            && newEntryVisitDraftResponse == nil && !newEntryVisitDraftReviewed && !isEditingEntry
    }

    var isEditingEntry: Bool {
        editingEntryId != nil
    }

    var canCreateEntry: Bool {
        selectedPatient != nil
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !newEntryEditorDocument.isEffectivelyEmpty
            && !isWorking
            && permitsCapability(NetworkCapabilityKey.writeClinicalDiary)
            && (mobileVisitDraft.map { mobileVisit?.registrationCanSubmit($0) == true } ?? true)
    }

    var isEditingTherapy: Bool {
        editingTherapyId != nil
    }

    var canCreateTherapy: Bool {
        selectedPatient != nil
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !newTherapyDrugName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !newTherapyDosage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !isWorking
    }

    var canUpdateEditingTherapy: Bool {
        editingTherapyId != nil
            && editingTherapyVersion != nil
            && selectedPatient != nil
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !editTherapyDrugName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !editTherapyDosage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !isWorking
    }

    var canUpdateEditingEntry: Bool {
        editingEntryId != nil
            && editingEntryVersion != nil
            && !editingEntryRequiresReconciliation
            && selectedPatient != nil
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && (editingEntryLockedFields.contains(.title) || !editEntryTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            && (editingEntryLockedFields.contains(.content) || !editEntryEditorDocument.isEffectivelyEmpty)
            && !isWorking
            && permitsCapability(NetworkCapabilityKey.writeClinicalDiary)
    }

    var isEditingCheckup: Bool {
        editingCheckupId != nil
    }

    var canCreateCheckup: Bool {
        selectedPatient != nil
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !newCheckupTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !isWorking
    }

    var canUpdateEditingCheckup: Bool {
        editingCheckupId != nil
            && editingCheckupVersion != nil
            && selectedPatient != nil
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !editCheckupTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !isWorking
    }

    var isEditingObservation: Bool {
        editingObservationId != nil
    }

    var canCreateObservation: Bool {
        selectedPatient != nil
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !newObservationDisplay.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !newObservationCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !newObservationValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !newObservationUnitCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !isWorking
    }

    var canCreateServicePrescription: Bool {
        selectedPatient != nil
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !newServiceName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !isWorking
    }

    var canCreateProstheticPrescription: Bool {
        selectedPatient != nil
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !newProstheticDescription.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !isWorking
    }

    var canPrepareFHIRExport: Bool {
        selectedPatient != nil
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !isWorking
            // The export validates against the FSE before it writes anything,
            // so the capability it needs is the validation one.
            && permitsCapability(NetworkCapabilityKey.fseValidate)
    }

    var canUpdateEditingObservation: Bool {
        editingObservationId != nil
            && editingObservationVersion != nil
            && selectedPatient != nil
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !editObservationDisplay.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !editObservationCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !editObservationValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !editObservationUnitCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !isWorking
    }

    func canMutateEntry(_ entry: HomeBaseEntrySummary) -> Bool {
        !entry.id.hasPrefix("dx1.") && entry.deletedAt == nil
            && selectedPatient?.id == entry.patientId
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !isWorking
            && permitsCapability(NetworkCapabilityKey.writeClinicalDiary)
    }

    func canRestoreEntry(_ entry: HomeBaseEntrySummary) -> Bool {
        entry.deletedAt != nil
            && selectedPatient?.id == entry.patientId
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !isWorking
    }

    func canMutateTherapy(_ therapy: HomeBaseTherapySummary) -> Bool {
        therapy.deletedAt == nil
            && selectedPatient?.id == therapy.patientId
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !isWorking
    }

    func canMutateCheckup(_ checkup: HomeBaseCheckupSummary) -> Bool {
        checkup.deletedAt == nil
            && selectedPatient?.id == checkup.patientId
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !isWorking
    }

    func canMutateObservation(_ observation: HomeBaseObservationSummary) -> Bool {
        observation.deletedAt == nil
            && selectedPatient?.id == observation.patientId
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !isWorking
    }

    func canMutateServicePrescription(_ prescription: HomeBaseServicePrescriptionSummary) -> Bool {
        selectedPatient?.id == prescription.patientId
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            && !isWorking
    }

    func canBookServicePrescription(_ prescription: HomeBaseServicePrescriptionSummary) -> Bool {
        canMutateServicePrescription(prescription)
            && prescription.status == PairedServicePrescriptionStatus.prescribed.rawValue
    }

    func canPerformServicePrescription(_ prescription: HomeBaseServicePrescriptionSummary) -> Bool {
        canMutateServicePrescription(prescription)
            && [
                PairedServicePrescriptionStatus.prescribed.rawValue,
                PairedServicePrescriptionStatus.booked.rawValue,
            ].contains(prescription.status)
    }

    func canReceiveReportServicePrescription(_ prescription: HomeBaseServicePrescriptionSummary) -> Bool {
        canMutateServicePrescription(prescription)
            && prescription.status != PairedServicePrescriptionStatus.reportReceived.rawValue
            && prescription.status != PairedServicePrescriptionStatus.cancelled.rawValue
    }

    func canCancelServicePrescription(_ prescription: HomeBaseServicePrescriptionSummary) -> Bool {
        canMutateServicePrescription(prescription)
            && prescription.status != PairedServicePrescriptionStatus.cancelled.rawValue
            && prescription.status != PairedServicePrescriptionStatus.performed.rawValue
            && prescription.status != PairedServicePrescriptionStatus.reportReceived.rawValue
    }

    func canTestProstheticPrescription(_ prescription: HomeBaseProstheticPrescriptionSummary) -> Bool {
        selectedPatient?.id == prescription.patientId
            && sessionCookie != nil
            && pairedCredentials != nil
            && connectionState == .pairedOnline
            // WUL-800: il collaudo si offre solo dove la tabella lo ammette; uno stato sconosciuto lo decide il server.
            && (PairedProstheticPrescriptionStatus(rawValue: prescription.status).map { $0.allowedTargets.contains(.tested) } ?? true)
            && !isWorking
    }
}

struct PairedTherapyDiagnosisChoice: Hashable {
    let tag: String
    let label: String
}

/// Field-crypto failures surfaced to the operator when a write cannot be sealed.
enum PairedCryptoError: LocalizedError {
    case keyUnavailable
    case sealFailed
    case attachmentCacheUnavailable

    var errorDescription: String? {
        switch self {
        case .keyUnavailable:
            return "Cifratura non disponibile: riaccedi con il PIN operatore prima di salvare."
        case .sealFailed:
            return "Cifratura del campo non riuscita: riprova."
        case .attachmentCacheUnavailable:
            return "Carica i documenti del paziente corrente prima di collegarli alla voce."
        }
    }
}

extension HomeBaseValidatePatientExportResponse {
    var totalErrorCount: Int {
        therapyMedication.errorCount + observationVitals.errorCount
    }

    var totalWarningCount: Int {
        therapyMedication.warningCount + observationVitals.warningCount
    }
}
