import type { PatientIdentifierType, BirthDatePrecision } from './../../patient-identity';
// Codex: created 2026-02-01

/* @Codex */
import type { TerritorialPackCapability } from '../../territorial-pack-contract';
import type { DocumentOcrQueueReason, DocumentOcrQueueState } from '../../domain/documents/document-ocr-queue';

export type PatientSummary = {
    id: string;
    firstName: string;
    lastName: string;
    birthDate: string | null;
    taxCode: string;
    identifierType?: PatientIdentifierType;
    birthDatePrecision?: BirthDatePrecision;
    birthYear?: number | null;
    isAdi: boolean | null;
    isArchived: boolean | null;
    /* @Codex */
    deletedAt?: string | null;
    /* @Codex */
    deletionReason?: string | null;
    /* @Codex */
    version: number;
    updatedAt: string | null;
    /* @Codex */
    diagnoses?: string | null;
};

export type PatientDetail = {
    id: string;
    firstName: string;
    lastName: string;
    birthDate: string | null;
    taxCode: string;
    identifierType?: PatientIdentifierType;
    birthDatePrecision?: BirthDatePrecision;
    birthYear?: number | null;
    address: string | null;
    phone: string | null;
    caregiver: string | null;
    /* @Codex */
    exemptions: string | null;
    /* @Codex */
    diagnoses: string | null;
    allergies?: string | null;
    /* @Codex */
    monitoringProfile: string | null;
    /* @Codex */
    statusReason: string | null;
    /* @Codex */
    archiveReason: string | null;
    /* @Codex */
    archiveNote: string | null;
    notes: string | null;
    /* @Codex */
    aiSummary: string | null;
    /* @Codex */
    aiSummaryGeneratedAt: string | null;
    /* @Codex */
    aiSummaryContextHash: string | null;
    /* @Codex */
    documentInsights: string | null;
    isAdi: boolean | null;
    isArchived: boolean | null;
    /* @Codex */
    deletedAt?: string | null;
    /* @Codex */
    deletionReason?: string | null;
    /* @Codex */
    version: number;
    ambulatoryId: string | null;
    createdAt: string | null;
    updatedAt: string | null;
};

export type AmbulatorySummary = {
    id: string;
    name: string;
    address: string | null;
    parentId: string | null;
    type: string | null;
    description: string | null;
    isDefault: boolean | null;
    version: number;
    createdAt: string | null;
};

export type EntrySummary = {
    recordedBy?: string | null;
    id: string;
    patientId: string;
    type: string;
    /* @Codex */
    title: string;
    date: string;
    content: string;
    /* @Codex */
    setting: string | null;
    /* @Codex */
    metadata: string | null;
    /* @Codex */
    attachments: string | null;
    /* @Codex */
    deletedAt: string | null;
    /* @Codex */
    deletionReason: string | null;
    /* @Codex */
    version: number;
    createdAt: string | null;
    /* @Codex */
    updatedAt: string | null;
};

export type TherapySummary = {
    id: string;
    patientId: string;
    drugName: string;
    /* @Codex */
    aic: string | null;
    /* @Codex */
    atc: string | null;
    activePrinciple: string | null;
    dosage: string;
    motivation: string | null;
    diagnosisCode: string | null;
    diagnosisName: string | null;
    status: string;
    startDate: string | null;
    endDate: string | null;
    /* @Codex */
    version: number;
    createdAt: string | null;
    /* @Codex */
    updatedAt: string | null;
    /* @Codex */
    deletedAt: string | null;
    /* @Codex */
    deletionReason: string | null;
};

export type CheckupSummary = {
    id: string;
    patientId: string;
    date: string;
    title: string;
    notes: string | null;
    status: string;
    source: string | null;
    /* @Codex */
    version: number;
    createdAt: string | null;
    /* @Codex */
    updatedAt: string | null;
    /* @Codex */
    deletedAt: string | null;
    /* @Codex */
    deletionReason: string | null;
};

/* @Codex */
export type ObservationSummary = {
    id: string;
    patientId: string;
    codeSystem: string;
    code: string;
    display: string;
    unitSystem: string;
    unitCode: string;
    value: string;
    notes: string | null;
    /* @Codex */
    refLow: string | null;
    /* @Codex */
    refHigh: string | null;
    /* @Codex */
    refText: string | null;
    observedAt: string;
    source: string | null;
    /* @Codex */
    version: number;
    createdAt: string | null;
    /* @Codex */
    updatedAt: string | null;
    /* @Codex */
    deletedAt: string | null;
    /* @Codex */
    deletionReason: string | null;
};

/* @Codex */
export type AttachmentSummary = {
    currentness: { sourceRef: string; revision: number; freshnessEpoch: number };
    id: string;
    patientId: string;
    name: string;
    type: string;
    size: number;
    path: string;
    summarySnapshot: string | null;
    parseEvidenceArtifactSnapshot: string | null;
    ocrQueueState: DocumentOcrQueueState | null;
    ocrQueueReason: DocumentOcrQueueReason | null;
    ocrQueueUpdatedAt: string | null;
    ocrReplayArtifactSnapshot: string | null;
    createdAt: string | null;
};

/* @Codex */
export type AttachmentDetail = AttachmentSummary & {
    data: string | null;
};

/* @Codex */
export type DrugSummary = {
    aic: string;
    name: string;
    activePrinciple: string | null;
    company: string | null;
    packaging: string | null;
    class: string | null;
    price: number | null;
    atc: string | null;
};

/* @Codex */
export type ExemptionSummary = {
    code: string;
    description: string;
    type: string | null;
    source: string | null;
    startDate: string | null;
    endDate: string | null;
    isPharma: boolean | null;
    isSpecialist: boolean | null;
    isNational: boolean | null;
    updatedAt: string | null;
};

/* @Codex */
export type ServicePrescriptionSummary = {
    id: string;
    patientId: string;
    prescribedAt: string;
    status: string;
    category: string;
    priority: string | null;
    codeSystem: string | null;
    serviceCode: string | null;
    serviceName: string;
    clinicalQuestion: string | null;
    provider: string | null;
    scheduledAt: string | null;
    performedAt: string | null;
    reportReceivedAt: string | null;
    outcomeNote: string | null;
    requestReference: string | null;
    source: string;
    documentRefs: string | null;
    notes: string | null;
    version: number;
    createdAt: string | null;
    updatedAt: string | null;
};

/* @Codex */
export type ServicePrescriptionItemSummary = {
    id: string;
    patientId: string;
    prescriptionId: string;
    ordinal: number;
    status: string;
    category: string | null;
    codeSystem: string | null;
    serviceCode: string | null;
    serviceName: string;
    catalogEntryId: string | null;
    catalogDisplayName: string | null;
    matchStatus: string;
    confidence: string | null;
    evidence: string | null;
    notes: string | null;
    scheduledAt: string | null;
    performedAt: string | null;
    reportReceivedAt: string | null;
    outcomeNote: string | null;
    version: number;
    createdAt: string | null;
    updatedAt: string | null;
};

/* @Codex */
export type ProstheticPrescriptionSummary = {
    id: string;
    patientId: string;
    prescribedAt: string;
    status: string;
    category: string;
    isoCode: string | null;
    description: string;
    measures: string | null;
    clinicalReason: string | null;
    regionalPrescriptionId: string | null;
    supplier: string | null;
    collaudoAt: string | null;
    collaudoOutcome: string | null;
    source: string;
    documentRefs: string | null;
    notes: string | null;
    version: number;
    createdAt: string | null;
    updatedAt: string | null;
};

/* @Codex */
export type ServiceCatalogEntrySummary = {
    id: string;
    codeSystem: string;
    serviceCode: string;
    displayName: string;
    category: string;
    branchCode: string | null;
    synonyms: string | null;
    source: string;
    version: string | null;
    active: boolean;
    importedAt: string | null;
    updatedAt: string | null;
};

/* @Codex */
export type NetworkOperatingMode = 'local-only' | 'network-home-base';

/* @Codex */
export type NetworkSessionState =
    | 'local-only'
    | 'network-unpaired'
    | 'network-paired-online'
    | 'network-paired-offline-degraded';

/* @Codex */
export type NetworkReplicaState =
    | 'local-only'
    | 'unpaired'
    | 'online'
    | 'offline-deferred'
    | 'conflict-review';

/* @Codex */
export type NetworkReplicaAuthority = 'local-device' | 'paired-home-base';

/* @Codex */
export type NetworkReplicaPendingAction =
    | 'none'
    | 'pairing-required'
    | 'queue-snapshot'
    | 'manual-review';

/* @Codex */
export type NetworkReplicaSummary = {
    strategy: 'encrypted-snapshot-mirror';
    state: NetworkReplicaState;
    authority: NetworkReplicaAuthority;
    pendingAction: NetworkReplicaPendingAction;
    conflictMode: 'restore-preflight-plus-version-check';
    backupBoundary: 'artifact-v1-remains-backup-only';
    lastSnapshotAt: string | null;
    lastReconciledAt: string | null;
};

/* @Codex */
export type NetworkIdentityCredentialState = 'session-bound' | 'node-credentials-required';

/* @Codex */
export type NetworkIdentityLoginMode = 'single-local-user-default' | 'explicit-username-required';

/* @Codex */
export type NetworkIdentityAuthChannel = 'web' | 'native' | 'system' | 'none';

/* @Codex */
export type NetworkIdentityScopeSource = 'session-context' | 'node-default' | 'none';

/* @Codex */
export type NetworkIdentityOperatorSummary = {
    userId: string | null;
    username: string | null;
    displayName: string | null;
    role: string | null;
    authChannel: NetworkIdentityAuthChannel;
};

/* @Codex */
export type NetworkIdentityScopeSummary = {
    policy: 'session-context-else-node-default';
    /** Absent on older hosts; clients must negotiate before asserting scope. */
    requestBinding?: 'expected-ambulatory-id-v1';
    effectiveAmbulatoryId: string | null;
    effectiveAmbulatoryName: string | null;
    defaultAmbulatoryId: string | null;
    defaultAmbulatoryName: string | null;
    source: NetworkIdentityScopeSource;
};

/* @Codex */
export type NetworkIdentityAuditSummary = {
    actorType: 'user' | 'system';
    actorBinding: 'session-user' | 'token-only';
};

/* @Codex */
export type NetworkIdentitySummary = {
    identityModel: 'paired-device-plus-node-credentials';
    pairingBoundary: 'device-pairing-separate-from-operator-login';
    credentialState: NetworkIdentityCredentialState;
    loginMode: NetworkIdentityLoginMode;
    usernameHint: string | null;
    displayNameHint: string | null;
    operator: NetworkIdentityOperatorSummary;
    scope: NetworkIdentityScopeSummary;
    audit: NetworkIdentityAuditSummary;
    limitations: string[];
};

/* @Codex */
export type NetworkAiRuntimeMode =
    | 'local-ai'
    | 'centralized-available'
    | 'centralized-unavailable';

/* @Codex */
export type NetworkAiRuntimeLocalState = 'configured' | 'misconfigured';

/* @Codex */
export type NetworkAiRuntimeCentralState = 'disabled' | 'available' | 'unavailable';

/* @Codex */
export type NetworkAiRuntimeHardwareProfile = 'low' | 'medium' | 'high' | 'custom' | 'unknown';

/* @Codex */
export type NetworkAiRuntimeSurface =
    | 'patient-insight'
    | 'smart-import'
    | 'document-synthesis'
    | 'treatment-reasoning';

/* @Codex */
export type NetworkAiRuntimeKillSwitches = {
    patientInsight: 'enabled' | 'disabled';
    documentSynthesis: 'enabled' | 'disabled';
    smartImport: 'enabled' | 'disabled';
    treatmentReasoning: 'enabled' | 'disabled';
};

/* @Codex */
export type NetworkAiRuntimeFabricProjection = {
    schemaVersion: 'mediflow.ai.network-fabric-status.v1';
    contractVersion: 'mediflow.ai.fabric.v1';
    access: 'status_only';
    pairedExecution: 'not_authorized';
    egressGateOpen: false;
    readinessNote: 'available_unqualified';
    fallback: 'denied_by_contract';
    venues: {
        local_process: 'configured' | 'misconfigured';
        home_base: 'host_configured' | 'host_unavailable' | 'disabled';
        on_device: 'not_implemented';
        cloud: 'egress_profile_closed';
    };
};

/* @Codex */
export type NetworkAiRuntimeSummary = {
    plane: 'ai-plane-separate-from-data-plane';
    mode: NetworkAiRuntimeMode;
    localRuntime: {
        provider: 'ollama';
        state: NetworkAiRuntimeLocalState;
        targetPolicy: 'loopback-only';
        hardwareProfile: NetworkAiRuntimeHardwareProfile;
        clinicalModel: string | null;
        reasoningModel: string | null;
        ocrModel: string | null;
    };
    centralRuntime: {
        state: NetworkAiRuntimeCentralState;
        capabilityStatus: NetworkCapabilityStatus;
        requiresPairing: true;
        executionTarget: 'paired-home-base';
        accessMode: 'status-only';
        executionAuthorized: false;
    };
    fabric: NetworkAiRuntimeFabricProjection;
    fallbackPolicy: 'ai-unavailable-no-automatic-fallback';
    rolloutGate: 'lane-benchmarks-and-rollout-governance-required';
    surfaces: NetworkAiRuntimeSurface[];
    killSwitches: NetworkAiRuntimeKillSwitches;
    guardrails: string[];
};

/* @Codex */
export type NetworkCapabilityStatus = 'available' | 'disabled' | 'planned' | 'unavailable';

/* @Codex */
export type NetworkCapabilityKey =
    | 'network.pairing.bootstrap'
    | 'network.ambulatories.write'
    | 'network.replica.readonly-patients'
    /* @Codex */
    | 'network.replica.readonly-clinical-diary'
    /* @Codex */
    | 'network.replica.write-patient-profile'
    /* @Codex */
    | 'network.replica.write-patient-lifecycle'
    /* @Codex */
    | 'network.replica.write-clinical-diary'
    /* @Codex */
    | 'network.replica.readonly-therapies'
    /* @Codex */
    | 'network.replica.write-therapies'
    /* @Codex */
    | 'network.replica.readonly-checkups'
    /* @Codex */
    | 'network.replica.readonly-agenda'
    /* @Codex */
    | 'network.replica.readonly-clinical-diary-global'
    /* @Codex */
    | 'network.replica.write-checkups'
    /* @Codex */
    | 'network.replica.readonly-observations'
    /* @Codex */
    | 'network.replica.write-observations'
    /* @Codex */
    | 'network.replica.readonly-service-prescriptions'
    /* @Codex */
    | 'network.replica.write-service-prescriptions'
    /* @Codex */
    | 'network.replica.readonly-prosthetic-prescriptions'
    /* @Codex */
    | 'network.replica.write-prosthetic-prescriptions'
    /* @Codex */
    | 'network.fse.validate'
    /* @Codex */
    | 'network.catalogs.readonly'
    /* @Codex */
    | 'network.replica.readonly-documents'
    /* @Codex */
    | 'network.replica.write-documents'
    /* @Codex */
    | 'network.compute.visit-draft'
    | 'network.replica.sync'
    | 'network.ai.central-runtime'
    | 'network.catalogs.sync'
    | 'local.backup.artifact.v1'
    | 'local.backup.scheduler.macos';

/* @Codex */
export type NetworkNodeSummary = {
    nodeId: string;
    displayName: string;
    role: 'home-base-candidate';
    operatingMode: NetworkOperatingMode;
    protocolVersion: string;
    transport: {
        apiBasePath: '/api/v1';
        tlsRequired: true;
        localTlsPort: 3443;
    };
};

/* @Codex */
export type NetworkSessionSummary = {
    nodeId: string;
    operatingMode: NetworkOperatingMode;
    sessionState: NetworkSessionState;
    pairingState: 'disabled' | 'required' | 'paired';
    trustedSession: boolean;
    degradedReason: string | null;
    authMode: 'bearer-token' | 'paired-client-plus-session';
    protocolVersion: string;
    replica: NetworkReplicaSummary;
};

/* @Codex */
export type NetworkCapability = {
    key: NetworkCapabilityKey;
    status: NetworkCapabilityStatus;
    requiresPairing: boolean;
    description: string;
};

/* @Codex */
export type NetworkCapabilitiesResponse = {
    hostPorts: import('../../network-host-ports').HostPortsContract;
    territorialPacks?: TerritorialPackCapability;
    nodeId: string;
    operatingMode: NetworkOperatingMode;
    protocolVersion: string;
    capabilities: NetworkCapability[];
};

/* @Codex */
export type NetworkPairingIntentRequest = {
    deviceName: string;
    clientPlatform: 'macos' | 'ios' | 'ipados' | 'windows' | 'linux';
    appVersion?: string | null;
    requestedCapabilities?: string[];
};

/* @Codex */
export type NetworkPairingIntentResponse = {
    intentId: string;
    status: 'pending-home-base-confirmation';
    nodeId: string;
    nodeDisplayName: string;
    protocolVersion: string;
    requestedAt: string;
    expiresAt: string;
    requestedBy: {
        deviceName: string;
        clientPlatform: 'macos' | 'ios' | 'ipados' | 'windows' | 'linux';
        appVersion: string | null;
    };
    requestedCapabilities: string[];
};

/* @Codex */
export type NetworkPairedClientSummary = {
    clientId: string;
    deviceName: string;
    clientPlatform: 'macos' | 'ios' | 'ipados' | 'windows' | 'linux';
    appVersion: string | null;
    grantedCapabilities: string[];
    pairedAt: string;
    lastSeenAt: string | null;
};

/* @Codex */
export type NetworkPairingConfirmationResponse = {
    intentId: string;
    status: 'paired';
    nodeId: string;
    nodeDisplayName: string;
    protocolVersion: string;
    pairedAt: string;
    pairedClientToken: string;
    pairedClient: NetworkPairedClientSummary;
    authHeaders: {
        clientIdHeader: 'x-mediflow-paired-client-id';
        clientTokenHeader: 'x-mediflow-paired-client-token';
        sessionCookie: 'mediflow_session';
    };
};

/* @Codex */
export type NetworkErrorResponse = {
    error: 'Bad Request' | 'Conflict' | 'Not Found';
    code:
        | 'PAIRING_REQUEST_INVALID'
        | 'NETWORK_MODE_DISABLED'
        | 'PAIRING_INTENT_NOT_FOUND'
        | 'PAIRING_INTENT_EXPIRED'
        | 'PAIRING_CLIENT_NOT_FOUND'
        | 'PAIRING_STATE_CONFLICT';
    message: string;
};
