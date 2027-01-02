import { captureWorkspaceList } from './workspace-list-client';
import { countIcd11WithoutReferences, type Icd11ReferenceCountSource } from './icd11-reference-count';
import type { EntryRevisionPage } from './entry-revision-view';
import { patientDisplayName, PatientIdentifierConflictError, PATIENT_IDENTIFIER_DUPLICATE, type PatientIdentifierType, type BirthDatePrecision } from './patient-identity';
import {
    DIARY_REVISION_PREFIX, LEGACY_REVISION_MESSAGE, LEGACY_REVISION_REQUIRED,
    openLegacyDiaryRevision, prepareLegacyRevisionProtection, type LegacyRevisionProtection,
} from './diary-revision-envelope';
import { decodeBase64, encodeBase64, openPatientDocumentFile, sealPatientDocumentFile } from './security/attachment-file-envelope';
import type { PatientAllergy } from './patient-allergies';
import backupEncryptedFields from './backup-encrypted-fields.json';
import type { ProstheticsCatalogSelection, ProstheticsSnapshot } from './reference-data/prosthetics-catalog-contract';
// API Client Facade for SQLite Backend
// Replaces Dexie DB with Fetch calls

import { encryptData, decryptData } from './security/security';
import type { WhoReference } from './reference-data/icd11-reference';
import { notifyDbChange } from './live-query';
import { isRecord } from './is-record';
import { validCurrentness, AttachmentCollectionChangedError, AttachmentLegalHoldError, ReportWaitChangedError, isAttachmentCollectionChangedPayload, isLegalHoldPayload, isReportWaitChangedPayload, type AttachmentCollectionView } from './attachment-collection-client';
import {
    LOCKED_DATA_PLACEHOLDER,
    isLockedDataPlaceholder,
    isEncryptedFieldValue,
    rememberLockedCiphertext,
    takeLockedCiphertext,
} from './locked-field-guard';
import { LOCKED_FIELD_PLACEHOLDER_REJECTED, LOCKED_FIELD_WRITE_MESSAGE } from './locked-field-write-admission';
import { clearReadProofLedger, noteDecryptedEnvelope, readProofSession, sha256Hex } from './read-proof-ledger';
import type { PatientVersionConflictPayload } from './patient-concurrency';
import { isVersionConflictPayload, type VersionConflictPayload } from './version-concurrency';
import { revivePatientStructuredFields } from './patient-structured-fields';
import type { BackupRestorePreflightResult } from './backup-restore-preflight';
import type { DocumentEvidencePack } from './domain/documents/document-evidence-pack';
import type { HostDocumentOcrQueueReason, DocumentOcrQueueState } from './domain/documents/document-ocr-queue';
import { BACKUP_ROWS_HEADER, BACKUP_ROWS_TRANSPORT, BACKUP_ROWS_TRANSPORT_HEADER } from './backup-row-layout';
import { assertBackupReadableWithKey, BackupRestoreKeyError } from './backup-restore-key-check';
import {
    buildApiTableFetchErrorMessage,
    captureApiReadSession,
    isApiTableAuthUnavailableStatus,
    isApiTableUnavailableStatus,
    notifyApiAuthUnavailable,
} from './api-table-response';

function checkReconciliationConflict(response: Response, payload: unknown) {
    if (response.status === 409 && isRecord(payload) && payload.code === 'RECONCILIATION_CHANGED') throw new ApiWriteRejectedError(409);
}

export class ApiWriteRejectedError extends Error {
    constructor(readonly status: number, readonly attachmentChanged = false) { super('Update rejected'); }
}

export type ApiVersionConflictPayload =
    | PatientVersionConflictPayload
    | VersionConflictPayload;

// Historical document insight persisted from local extraction and review-only synthesis
export type DocumentQualityLevel = 'green' | 'yellow' | 'red';

export interface DocumentDiagnosisSuggestion {
    code: string;
    description: string;
    system: 'ICD-9' | 'ICD-10' | 'ICD-11';
    evidence?: string;
    confidence?: 'high' | 'medium' | 'low';
}

export interface DocumentInsight {
    id: string;
    attachmentId?: string;
    date: Date | null;
    fileName: string;
    rawMarkdown: string;  // Immutable source text retained for historical compatibility
    summary: string;      // Historical review-only synthesis on locally extracted text
    evidencePack?: DocumentEvidencePack;
    quality?: {
        level: DocumentQualityLevel;
        reason?: string;
    };
    extractedData?: {
        diagnosis?: string;
        medications?: string[];
        labs?: Record<string, string>;
        diagnoses?: DocumentDiagnosisSuggestion[];
    };
    autofill?: {
        appliedDiagnoses?: string[];
    };
    // Classificazione deterministica pre-LLM (router di classe) e data documento
    // dal nome file: segnali additivi, non alterano il flusso di sintesi.
    routedClass?: {
        classification: string;
        confidence: string;
        synthesis?: {
            kind: 'deterministic';
            rationale: string;
        };
    };
    documentDate?: string;
}

export type PatientLookupRow = Readonly<{
    id: string;
    firstName: string;
    lastName: string;
    taxCode: string;
    isArchived: boolean;
    deletedAt: Date | null;
}>;

const READ_ONLY_LOOKUP_ROW = '__mediflowReadOnlyLookupRow' as const;
const textField = (value: unknown) => typeof value === 'string' ? value : '';
const dateField = (value: unknown): Date | null => {
    if (value instanceof Date) return value;
    return typeof value === 'string' && value.length > 0 ? new Date(value) : null;
};

function toPatientLookupRow(raw: unknown): PatientLookupRow {
    const row = isRecord(raw) ? raw : {};
    return Object.freeze({
        id: textField(row.id), firstName: textField(row.firstName), lastName: textField(row.lastName), taxCode: textField(row.taxCode),
        isArchived: Boolean(row.isArchived), deletedAt: dateField(row.deletedAt), [READ_ONLY_LOOKUP_ROW]: true,
    });
}

export interface Patient {
    id: string;
    firstName: string;
    lastName: string;
    taxCode: string;
    identifierType?: PatientIdentifierType;
    birthDatePrecision?: BirthDatePrecision;
    birthYear?: number | null;
    birthDate?: Date;
    address: string;
    phone: string;
    isAdi?: boolean;
    isArchived?: boolean;
    caregiver?: string;
    updatedAt: Date;
    createdAt: Date;
    deletedAt?: Date;
    deletionReason?: string;
    archiveReason?: string | null;
    archiveNote?: string | null;
    aiSummary?: string;
    // Ciclo di vita dell'insight: quando e stato generato e hash deterministico del
    // contesto clinico su cui poggia. Non PHI (id + timestamp), quindi non cifrati.
    aiSummaryGeneratedAt?: Date;
    aiSummaryContextHash?: string;
    documentInsights?: DocumentInsight[]; // Last 3 scanned docs
    exemptions?: string[];
    exemptionDetails?: VisitExemption[];
    notes?: string;
    monitoringProfile?: string;
    diagnoses?: Diagnosis[];
    allergies?: PatientAllergy[];
    ambulatoryId?: string;
    version?: number;
}

export interface Ambulatory {
    id: string;
    name: string;
    address?: string;
    parentId?: string | null;
    type?: 'live' | 'test';
    description?: string;
    isDefault?: boolean;
    version?: number;
    createdAt: Date;
}

export interface VisitExemption {
    catalogUpdatedAt: string | null;
    id: string;
    sourceEntryId: string;
    code: string;
    description: string;
    startDate: string;
}

export interface Diagnosis {
    attestation?: import('./clinical-attestation').Attestation;
    id?: string;
    sourceEntryId?: string;
    code: string;
    description: string;
    system: string;
    date: Date | null;
    canonicalUri?: string;
    reference?: WhoReference;
}

export interface ClinicalEntry {
    sourceEntryId?: string | null;
    recordedBy?: string | null;
    id: string;
    patientId: string;
    date: Date;
    type: 'visit' | 'phone' | 'exam' | 'hospitalization' | 'access' | 'note' | 'scale' | 'remote';
    title: string;
    content: string;
    createdAt: Date;
    updatedAt: Date;
    deletedAt?: Date | null;
    deletionReason?: string | null;
    version?: number;
    metadata?: Record<string, unknown>;
    attachments?: string[];
    setting?: 'home' | 'hospital' | 'ambulatory';
}

export type SissHandoffOutcome = 'started' | 'completed' | 'blocked' | 'cancelled';

export interface SissHandoffEvent {
    version?: number;
    id: string;
    patientId: string;
    action: string;
    moduleLabel: string;
    reason?: string;
    startedAt: Date;
    completedAt?: Date;
    outcome: SissHandoffOutcome;
    nextAction?: string;
    notes?: string;
    correlationId?: string;
    createdAt: Date;
    updatedAt: Date;
}

// Fields that should be encrypted for each table
const ENCRYPTED_FIELDS: Record<string, string[]> = backupEncryptedFields;

export interface ApiTableQuery {
    entryId?: string;
    patientId?: string;
    limit?: number;
    orderBy?: string;
    orderDir?: 'asc' | 'desc';
    metadataOnly?: boolean;
    includeDeleted?: boolean;
}

export type PatientCreateClientContext = Readonly<{
    nonce: string;
    ambulatoryId: string;
    expiresAt: number;
    signal: AbortSignal;
    isCurrent: () => boolean;
}>;
export type TherapyDeleteClientContext = Readonly<{
    signal: AbortSignal;
    isCurrent: () => boolean;
}>;
export type AttachmentCurrentness = Readonly<{ sourceRef: string; revision: number; freshnessEpoch: number }>;
export type AttachmentWritePrecondition = Readonly<{ attachmentId: string; patientId: string; expected: AttachmentCurrentness }>;

/** Capture the displayed record, never refresh a precondition while dispatching a write. */
export function captureAttachmentWritePrecondition(record: Pick<Attachment, 'id' | 'patientId' | 'currentness'>): AttachmentWritePrecondition {
    const value = record.currentness;
    if (!record.id || !record.patientId || !validCurrentness(value)) throw new Error('Attachment precondition unavailable');
    return Object.freeze({ attachmentId: record.id, patientId: record.patientId, expected: Object.freeze({ ...value }) });
}

/** A write whose answer never arrived may have committed: its collection view cannot be sent again. */
function retireOnFailure<R>(pending: Promise<R>, view: AttachmentCollectionView): Promise<R> {
    return pending.catch((error: unknown) => { view.invalidate(); throw error; });
}

function parseJsonOrNull(text: string): unknown {
    try { return JSON.parse(text); } catch { return null; }
}

class LockedFieldWriteRejection extends Error {}

function lockedFieldWriteRejection(payload: unknown): LockedFieldWriteRejection | null {
    const refusal = payload as { code?: unknown; error?: unknown } | null;
    return refusal?.code === LOCKED_FIELD_PLACEHOLDER_REJECTED && typeof refusal.error === 'string'
        ? new LockedFieldWriteRejection(refusal.error)
        : null;
}

export type SissHandoffWritePrecondition = Readonly<{ id: string; patientId: string; version: number }>;

export function captureSissHandoffWritePrecondition(record: Pick<SissHandoffEvent, 'id' | 'patientId' | 'version'>): SissHandoffWritePrecondition {
    if (!record.id || !record.patientId?.trim() || !Number.isSafeInteger(record.version) || record.version! < 1) {
        throw new Error('Ricarica il diario SISS prima di modificare questa voce.');
    }
    return Object.freeze({ id: record.id, patientId: record.patientId, version: record.version! });
}

/** A draft may only be submitted against the record on which editing began. */
export function resolveSissHandoffDraftPrecondition(
    draft: SissHandoffWritePrecondition | null,
    displayed: Pick<SissHandoffEvent, 'id' | 'patientId' | 'version'>,
): SissHandoffWritePrecondition {
    const observed = captureSissHandoffWritePrecondition(displayed);
    if (draft && (draft.id !== observed.id || draft.patientId !== observed.patientId || draft.version !== observed.version)) {
        throw new Error('Il passaggio SISS è cambiato durante la compilazione. Ricarica il diario e ricompila la chiusura.');
    }
    return draft ?? observed;
}

type ApiDeleteOptions = {
    prescriptionItems?: ReadonlyArray<{ id: string; version: number }>;
    sissPrecondition?: SissHandoffWritePrecondition;
    attachmentPrecondition?: AttachmentWritePrecondition;
    /** The patient's documents as the user reviewed them; refused with AttachmentCollectionChangedError if they changed. */
    attachmentCollection?: AttachmentCollectionView;
    reopens?: readonly { id: string; version: number }[];
    suppressNotify?: boolean;
    version?: number;
    deletionReason?: string;
    deleteContext?: TherapyDeleteClientContext;
};
type ApiAddOptions = { suppressNotify?: boolean; attachmentCollection?: AttachmentCollectionView; closes?: readonly { id: string; version: number }[]; signal?: AbortSignal };
export type PatientAddOptions = ApiAddOptions & { createContext?: PatientCreateClientContext };

const rowDateFields = [
    'createdAt', 'updatedAt', 'birthDate', 'date', 'deletedAt', 'startDate',
    'endDate', 'observedAt', 'prescribedAt', 'collaudoAt', 'startedAt', 'completedAt',
    'scheduledAt', 'performedAt', 'reportReceivedAt', 'importedAt',
];

const versionedEntities = new Map([
    ['patients', 'patient'], ['ambulatories', 'ambulatory'], ['entries', 'entry'], ['checkups', 'checkup'],
    ['therapies', 'therapy'], ['observations', 'observation'], ['service_prescriptions', 'service prescription'],
    ['service_prescription_items', 'service prescription item'], ['prosthetic_prescriptions', 'prosthetic prescription'],
]);

class ApiTable<T, AddOptions extends ApiAddOptions = ApiAddOptions> {
    private readonly versionedEntity: string | undefined;
    private endpoint: string;
    private tableName: string;
    private getMasterKey: () => CryptoKey | null;
    protected getReadSession: () => AbortSignal | null;

    constructor(endpoint: string, tableName: string, getMasterKey: () => CryptoKey | null, getReadSession: () => AbortSignal | null) {
        this.endpoint = endpoint;
        this.tableName = tableName;
        this.versionedEntity = versionedEntities.get(tableName);
        this.getMasterKey = getMasterKey;
        this.getReadSession = getReadSession;
    }

    // --- Dexie Compatibility Query Builder ---

    filter(fn: (item: T) => boolean): ApiTable<T> {
        const clone = this.clone();
        clone._filterFn = fn;
        return clone;
    }

    // Internal state for query building
    private _filterFn?: (item: T) => boolean;
    /* STREAM B: server-side query params (kill the full-table fetch). Only set via
       .query(); serialized into buildListEndpoint so the server filters/sorts and
       we decrypt only what returns. */
    private _serverQuery?: ApiTableQuery;

    private clone(): ApiTable<T> {
        const copy = new ApiTable<T>(this.endpoint, this.tableName, this.getMasterKey, this.getReadSession);
        copy._filterFn = this._filterFn;
        copy._serverQuery = this._serverQuery;
        return copy;
    }

    /* STREAM B: parametrized server-side query. Unlike .filter(fn) (a JS predicate
       that cannot be serialized), these params are pushed to the list endpoint so
       the server does the filtering/sorting/pagination and we only download and
       decrypt the rows that come back. Chainable + terminal-compatible with the
       Dexie shim: call .toArray() after. */
    query(params: ApiTableQuery): ApiTable<T> {
        const clone = this.clone();
        clone._serverQuery = { ...clone._serverQuery, ...params };
        return clone;
    }

    async fetchList<R>(
        url: string, decodeRow: (row: unknown) => Promise<R> | R, reviveCached: (row: unknown) => R,
        options?: { signal?: AbortSignal; rejectAuthUnavailable?: boolean },
    ): Promise<R[]> {
        const { signal, sessionSignal, assertCurrent } = captureApiReadSession(this.getReadSession, options?.signal);
        assertCurrent();
        const decode = async (response: Response): Promise<R[]> => {
            const rawJson: unknown[] = await response.json();
            assertCurrent();
            const rows = await Promise.all(rawJson.map(decodeRow));
            assertCurrent();
            return rows;
        };
        const workspace = captureWorkspaceList(this.endpoint, url, sessionSignal);
        const res = workspace ? await workspace.fetch(signal, decode) : await fetch(url, { cache: 'no-store', signal });
        assertCurrent();
        let data: R[];
        if (Array.isArray(res)) data = res.map(reviveCached);
        else if (isApiTableAuthUnavailableStatus(res.status)) {
            notifyApiAuthUnavailable(res.status, sessionSignal);
            assertCurrent();
            if (options?.rejectAuthUnavailable) throw new Error('Authenticated list unavailable.');
            return [];
        } else if (!res.ok) throw new Error(`Failed to fetch ${this.endpoint}`);
        else data = await decode(res);
        workspace?.assertCurrent();
        return data;
    }

    async toArray(options?: { signal?: AbortSignal; rejectAuthUnavailable?: boolean }): Promise<T[]> {
        const data = await this.fetchList(this.buildListEndpoint(), item => this.decryptItem(this.reviveRow(item)), row => this.reviveRow(row), options);
        return this._filterFn ? data.filter(this._filterFn) : data;
    }

    async count(): Promise<number> {
        return (await this.toArray()).length;
    }

    private buildListEndpoint(): string {
        const search = new URLSearchParams();
        const q = this._serverQuery;
        if (q) {
            if (q.patientId) search.set('patientId', q.patientId);
            if (q.entryId !== undefined) search.set('entryId', q.entryId);
            if (typeof q.limit === 'number') search.set('limit', String(q.limit));
            if (q.orderBy) search.set('orderBy', q.orderBy);
            if (q.orderDir) search.set('orderDir', q.orderDir);
            if (q.metadataOnly) search.set('metadata', 'true');
        }
        if (q?.includeDeleted) search.set('includeDeleted', 'true');

        const qs = search.toString();
        if (!qs) return this.endpoint;
        const separator = this.endpoint.includes('?') ? '&' : '?';
        return `${this.endpoint}${separator}${qs}`;
    }

    async get(id: string, options?: { signal?: AbortSignal }): Promise<T | undefined> {
        const { signal, sessionSignal, assertCurrent } = captureApiReadSession(this.getReadSession, options?.signal);
        assertCurrent();
        const res = await fetch(`${this.endpoint}/${id}`, { cache: 'no-store', ...(signal ? { signal } : {}) });
        assertCurrent();
        if (isApiTableAuthUnavailableStatus(res.status)) {
            notifyApiAuthUnavailable(res.status, sessionSignal);
            assertCurrent();
            return undefined;
        }
        if (isApiTableUnavailableStatus(res.status)) return undefined;
        if (!res.ok) throw new Error(buildApiTableFetchErrorMessage(this.endpoint, id, res.status, res.statusText));
        const raw = await res.json();
        assertCurrent();
        const item = await this.decryptItem(this.reviveRow(raw));
        assertCurrent();
        return item;
    }

    // STREAM B: scope the notification to this table so useLiveQuery subscribers
    // scoped to other tables don't needlessly re-run.
    private emitChange() {
        notifyDbChange(this.tableName);
    }

    async add(item: T, options?: AddOptions): Promise<string> {
        const fenced = options != null && 'createContext' in options;
        const context = fenced ? (options as PatientAddOptions).createContext : undefined;
        const key = fenced ? this.getMasterKey() : null;
        const signal = context?.signal ?? options?.signal;
        const assertCurrent = () => {
            if (!fenced) { signal?.throwIfAborted(); return; }
            if (this.tableName !== 'patients' || !context || !/^[a-f0-9]{64}$/u.test(context.nonce)
                || typeof context.ambulatoryId !== 'string' || !context.ambulatoryId || context.ambulatoryId.length > 128
                || /[\u0000-\u0020\u007f]/u.test(context.ambulatoryId)
                || !Number.isSafeInteger(context.expiresAt) || context.expiresAt <= Date.now()
                || !key || this.getMasterKey() !== key || !context.signal
                || typeof context.isCurrent !== 'function' || !context.isCurrent()) {
                throw new Error('Patient create context unavailable.');
            }
            context.signal.throwIfAborted();
        };
        assertCurrent();
        const collection = this.attachmentCollectionFor((item as { patientId?: unknown }).patientId, options?.attachmentCollection);
        const encryptedItem = await this.encryptItem(item);
        assertCurrent();
        // attachment creation time remains owned by the host.
        if (this.tableName === 'attachments') {
            delete encryptedItem.createdAt;
            delete encryptedItem.currentness;
        }
        const request = fetch(this.endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(context ? {
                'X-MediFlow-Patient-Create-Mode': 'fixed-preview-v1',
                'X-MediFlow-Patient-Create-Context': context.nonce,
                'X-MediFlow-Patient-Create-Target': context.ambulatoryId,
            } : {}) },
            ...(signal ? { signal } : {}),
            body: JSON.stringify(collection ? { ...encryptedItem, expectedCollection: collection.expected(), closes: options?.closes?.map(({ id, version }) => ({ id, version })) } : encryptedItem)
        });
        const res = await (collection ? retireOnFailure(request, collection) : request);
        assertCurrent();
        if (!res.ok) {
            if (this.tableName === 'patients' && res.status === 409 && typeof res.clone === 'function') {
                const payload = await res.clone().json().catch(() => null);
                if (payload?.code === PATIENT_IDENTIFIER_DUPLICATE.code) throw new PatientIdentifierConflictError();
            }
            // Fenced errors never echo server/driver bodies containing patient data.
            if (fenced) {
                const payload = res.status === 400 && typeof res.json === 'function' ? await res.json().catch(() => null) : null;
                assertCurrent();
                throw lockedFieldWriteRejection(payload) ?? new Error('Patient create was not confirmed.');
            }
            const errorText = await res.text();
            const payload = parseJsonOrNull(errorText);
            checkReconciliationConflict(res, payload);
            if (collection) {
                if (res.status === 409 && isAttachmentCollectionChangedPayload(payload)) throw new AttachmentCollectionChangedError();
                if (res.status === 409 && isReportWaitChangedPayload(payload)) throw new ReportWaitChangedError();
                collection.invalidate();
            }
            const rejected = lockedFieldWriteRejection(payload);
            if (rejected) throw rejected;
            // A precondition refusal carries a message written for the user (e.g. PROSTHETICS_CATALOG_REQUIRED).
            const refusal = res.status === 412 ? payload as { code?: unknown; error?: unknown } | null : null;
            if (refusal && typeof refusal.code === 'string' && /^[A-Z_]+$/u.test(refusal.code) && typeof refusal.error === 'string') {
                throw new Error(refusal.error);
            }
            throw new Error(`Failed to add item: ${res.status} ${res.statusText} - ${errorText}`);
        }
        const data = await (collection ? retireOnFailure(res.json(), collection) : res.json());
        collection?.recordCreated(data?.id, data?.currentness);
        assertCurrent();
        if (!options?.suppressNotify) this.emitChange();
        return data.id;
    }

    async prepareWritePayload(item: Partial<T>, isPartial = false): Promise<Partial<T>> {
        return this.encryptItem(item, isPartial);
    }

    // Alias for Dexie compatibility (Upsert-like behavior)
    async put(item: T, options?: { suppressNotify?: boolean }): Promise<string> {
        return this.add(item, options as AddOptions);
    }

    async update(id: string, changes: Partial<T>, options?: {
        suppressNotify?: boolean; signal?: AbortSignal;
        attachmentPrecondition?: AttachmentWritePrecondition; sissPrecondition?: SissHandoffWritePrecondition;
        legacyRevisionProtection?: LegacyRevisionProtection;
    }): Promise<void> {
        const attachment = this.attachmentWritePayload(id, options?.attachmentPrecondition);
        const precondition = this.sissWritePayload(id, options?.sissPrecondition) ?? attachment;
        const maybeVersion = (changes as Record<string, unknown> | undefined)?.version;
        if (this.versionedEntity && typeof maybeVersion !== 'number') {
            throw new Error(`Missing required version for ${this.versionedEntity} update`);
        }

        const key = this.getMasterKey();
        const protection = this.tableName === 'entries' ? options?.legacyRevisionProtection : undefined;
        const encryptedChanges = await this.encryptItem(changes as T, true);
        options?.signal?.throwIfAborted();
        if (protection && this.getMasterKey() !== key) throw new Error(LEGACY_REVISION_MESSAGE);
        const res = await fetch(`${this.endpoint}/${id}`, {
            method: 'PUT',
            ...(options?.signal ? { signal: options.signal } : {}),
            headers: { 'Content-Type': 'application/json' },
            ...(protection || attachment ? { redirect: 'error' } : {}),
            body: JSON.stringify({ ...encryptedChanges, ...precondition, ...(protection ? { legacyRevisionProtection: protection } : {}) })
        });
        if (!res.ok) {
            const payload = await res.json().catch(() => null);
            checkReconciliationConflict(res, payload);
            if (res.status === 409 && isVersionConflictPayload(payload)) {
                throw new ApiConflictError(payload);
            }
            if (this.tableName === 'entries' && res.status === 409 && payload?.code === LEGACY_REVISION_REQUIRED) {
                throw new Error(LEGACY_REVISION_MESSAGE);
            }
            if (this.tableName === 'patients') {
                if (res.status === 409 && payload?.code === PATIENT_IDENTIFIER_DUPLICATE.code) throw new PatientIdentifierConflictError();
                const rejected = lockedFieldWriteRejection(payload);
                if (rejected) throw rejected;
            }
            if (['therapies', 'attachments'].includes(this.tableName) && [400, 401, 403, 404, 409, 413, 422, 423].includes(res.status)) {
                throw new ApiWriteRejectedError(res.status, res.status === 409 && payload?.error === 'Attachment changed; reload and retry');
            }
            if (this.tableName === 'siss_handoff_events') throw new Error(res.status === 409
                ? 'Il passaggio SISS è cambiato. Ricarica il diario prima di riprovare.' : 'Modifica del passaggio SISS non riuscita.');
            throw new Error("Failed to update item");
        }
        if (attachment) {
            const { success, currentness } = await res.json();
            const { sourceRef, revision, freshnessEpoch } = attachment.expected;
            if (res.status !== 200 || success !== true || !validCurrentness(currentness) || currentness.sourceRef !== sourceRef
                || currentness.revision !== revision + 1 || currentness.freshnessEpoch !== freshnessEpoch + 1) throw new Error('Unconfirmed attachment update');
        }
        if (!options?.suppressNotify) this.emitChange();
    }

    async delete(id: string, options?: ApiDeleteOptions): Promise<void> {
        const precondition = this.sissWritePayload(id, options?.sissPrecondition) ?? this.attachmentWritePayload(id, options?.attachmentPrecondition);
        const collection = this.attachmentCollectionFor(precondition && 'expected' in precondition ? precondition.patientId : undefined, options?.attachmentCollection);
        const fenced = options != null && 'deleteContext' in options;
        const context = fenced ? options.deleteContext : undefined;
        const key = fenced ? this.getMasterKey() : null;
        const signal = context?.signal;
        const isCurrent = context?.isCurrent;
        const assertCurrent = () => {
            if (!fenced) return;
            if (this.tableName !== 'therapies' || !context || !key || this.getMasterKey() !== key
                || !(signal instanceof AbortSignal) || signal.aborted
                || typeof isCurrent !== 'function' || isCurrent() !== true) {
                throw new Error('Therapy delete context unavailable.');
            }
        };
        try {
            assertCurrent();
            if (this.versionedEntity && typeof options?.version !== 'number') {
                throw new Error(`Missing required version for ${this.versionedEntity} delete`);
            }

            const init: RequestInit = { method: 'DELETE', ...(fenced ? { signal } : {}) };
            const encryptsDeletionReason = ENCRYPTED_FIELDS[this.tableName]?.includes('deletionReason') ?? false;
            const rawDeletionReason = options?.deletionReason ?? (encryptsDeletionReason ? 'web-delete' : undefined);
            if (precondition || typeof options?.version === 'number' || typeof rawDeletionReason === 'string') {
                const deletionReason = typeof rawDeletionReason === 'string'
                    ? await this.encryptDeleteField('deletionReason', rawDeletionReason)
                    : undefined;
                init.headers = { 'Content-Type': 'application/json' };
                init.body = JSON.stringify({
                    ...precondition,
                    ...(this.tableName === 'service_prescriptions' && options?.prescriptionItems ? { items: options.prescriptionItems } : {}),
                    ...(collection ? { expectedCollection: collection.expected() } : {}),
                    reopens: options?.reopens?.map(({ id, version }) => ({ id, version })),
                    ...(this.tableName !== 'siss_handoff_events' && typeof options?.version === 'number' ? { version: options.version } : {}),
                    ...(typeof deletionReason === 'string' ? { deletionReason } : {}),
                });
            }

            // Encryption is asynchronous: retire the write before dispatch, not just in the UI.
            assertCurrent();
            const request = fetch(`${this.endpoint}/${id}`, init);
            const res = await (collection ? retireOnFailure(request, collection) : request);
            assertCurrent();
            if (!res.ok) {
                const payload = await res.json().catch(() => null);
                assertCurrent();
                if (this.tableName === 'attachments' && res.status === 409 && isLegalHoldPayload(payload)) throw new AttachmentLegalHoldError();
                if (this.tableName === 'attachments' && res.status === 409 && isReportWaitChangedPayload(payload)) throw new ReportWaitChangedError();
                if (collection) {
                    if (res.status === 409 && isAttachmentCollectionChangedPayload(payload)) throw new AttachmentCollectionChangedError();
                    // A 409 or 404 on the row itself is a definite refusal; anything else may hide a commit.
                    if (res.status !== 404 && res.status !== 409) collection.invalidate();
                }
                if (res.status === 409 && isVersionConflictPayload(payload)) {
                    throw new ApiConflictError(payload);
                }
                const rejected = lockedFieldWriteRejection(payload);
                if (rejected) throw rejected;
                throw new Error(`Failed to delete item: ${res.status} ${res.statusText}`);
            }
            collection?.recordDeleted(id);
            if (!options?.suppressNotify) {
                this.emitChange();
                if (this.tableName === 'service_prescriptions' || this.tableName === 'service_prescription_items') notifyDbChange('observations');
            }
        } catch (error) {
            if (fenced && !(error instanceof ApiConflictError || error instanceof LockedFieldWriteRejection)) {
                throw new Error('Therapy delete was not confirmed.');
            }
            throw error;
        }
    }

    async bulkPut(items: T[]): Promise<void> {
        if (items.length === 0) return;
        // Keep encryption path active for all other tables and avoid request storms on large imports.
        const chunkSize = 25;
        for (let i = 0; i < items.length; i += chunkSize) {
            const chunk = items.slice(i, i + chunkSize);
            await Promise.all(chunk.map(item => this.put(item, { suppressNotify: true })));
        }
        this.emitChange();
    }

    async clear(): Promise<void> {
        const res = await fetch(this.endpoint, { method: 'DELETE' });
        if (res.ok) {
            this.emitChange();
            return;
        }

        // fallback for resources that expose only item-level DELETE.
        if (res.status !== 404 && res.status !== 405) {
            throw new Error(`Failed to clear table: ${res.status} ${res.statusText}`);
        }

        const items = await this.toArray({ rejectAuthUnavailable: true });
        const ids = items
            .map((item) => this.getItemIdentifier(item))
            .filter((value): value is string => Boolean(value));

        if (items.length > 0 && ids.length !== items.length) {
            throw new Error(`Failed to clear table ${this.tableName}: some records do not expose a supported identifier`);
        }

        const results = await Promise.allSettled(items.map(async (item) => {
            const id = this.getItemIdentifier(item);
            if (!id) {
                throw new Error(`Failed to clear table ${this.tableName}: some records do not expose a supported identifier`);
            }
            const version = this.getRecordVersion(item);
            return this.delete(id, { suppressNotify: true, version,
                ...(this.tableName === 'attachments' ? { attachmentPrecondition: captureAttachmentWritePrecondition(item as Attachment) } : {}),
                ...(this.tableName === 'siss_handoff_events' ? { sissPrecondition: captureSissHandoffWritePrecondition(item as SissHandoffEvent) } : {}) });
        }));
        const confirmed = results.filter(result => result.status === 'fulfilled').length;
        if (confirmed > 0) this.emitChange();
        const failure = results.find(result => result.status === 'rejected');
        if (failure?.status === 'rejected') {
            throw new Error(`Clear incomplete for ${this.tableName}: ${confirmed}/${items.length} deletions confirmed; reload before retrying`, { cause: failure.reason });
        }
    }

    private sissWritePayload(id: string, value?: SissHandoffWritePrecondition) {
        if (this.tableName !== 'siss_handoff_events') return undefined;
        if (!value || value.id !== id) throw new Error('Ricarica il diario SISS prima di modificare questa voce.');
        const captured = captureSissHandoffWritePrecondition(value);
        return { patientId: captured.patientId, version: captured.version };
    }

    private attachmentCollectionFor(patientId: unknown, view?: AttachmentCollectionView): AttachmentCollectionView | undefined {
        if (this.tableName !== 'attachments' || !view) return undefined;
        if (typeof patientId !== 'string' || patientId !== view.patientId) throw new Error('Attachment collection unavailable');
        return view;
    }

    private attachmentWritePayload(id: string, value?: AttachmentWritePrecondition) {
        if (this.tableName !== 'attachments') return undefined;
        if (!value || value.attachmentId !== id) throw new Error('Attachment precondition unavailable');
        const captured = captureAttachmentWritePrecondition({ id, patientId: value.patientId, currentness: value.expected });
        return { patientId: captured.patientId, expected: captured.expected };
    }

    private getItemIdentifier(item: unknown): string | null {
        if (!isRecord(item)) return null;
        const candidate = item.id ?? item.key ?? item.code ?? item.aic;
        return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate : null;
    }

    private getRecordVersion(item: unknown): number | undefined {
        return this.versionedEntity && isRecord(item) && typeof item.version === 'number' ? item.version : undefined;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private reviveRow(obj: any): T {
        if (!obj) return obj;
        for (const field of rowDateFields) {
            if (obj[field] && !(obj[field] instanceof Date)) obj[field] = new Date(obj[field]);
        }
        if (this.tableName === 'entries' && typeof obj.attachments === 'string' && obj.attachments.trimStart().startsWith('[')) {
            const ids = parseJsonOrNull(obj.attachments);
            if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) obj.attachments = ids;
        }
        return obj;
    }

    // --- Encryption Helpers ---

    private async encryptDeleteField(field: string, value: string): Promise<string> {
        const fields = ENCRYPTED_FIELDS[this.tableName];
        const key = this.getMasterKey();
        if (!fields?.includes(field) || !value) return value;
        if (!key) {
            throw new Error(`Encryption key unavailable for ${this.tableName}.${field}`);
        }

        const { iv, data } = await encryptData(value, key);
        return `ENC:${iv}:${data}`;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private async encryptItem(item: any, isPartial = false): Promise<any> {
        if (!item) return item;
        if (item[READ_ONLY_LOOKUP_ROW] === true) throw new Error('Read-only lookup rows cannot be saved.');

        if (this.tableName === 'therapies' && /^(?:suspended|paused)$/iu.test(String(item.status).trim()) && typeof item.dosage === 'string'
            && /\bsospes[ao]\s+(?:in\s+\w+\s+)?(?:in attesa di (?:chiarimento|verifica(?:re)?|conferma)|per (?:riconciliazione|posologia incompleta))\b/iu.test(item.dosage)) {
            throw new Error('Assunzione incerta. Inserisci la terapia tra quelle da verificare.');
        }
        const fields = ENCRYPTED_FIELDS[this.tableName];
        if (!fields) return item;

        const key = this.getMasterKey();
        const copy = { ...item };
        // WUL-323: the side-channel with ciphertext preserved by a failed decrypt
        // is not user data: strip it from the payload and use it to restore
        // locked fields instead of re-encrypting the placeholder over them.
        const lockedCiphertext = takeLockedCiphertext(copy);

        for (const field of fields) {
            if (isLockedDataPlaceholder(copy[field])) {
                const original = lockedCiphertext?.[field];
                if (isEncryptedFieldValue(original)) {
                    copy[field] = original;
                } else if (isPartial) {
                    console.warn(`Dropping locked field ${this.tableName}.${field} from update: original ciphertext unavailable`);
                    delete copy[field];
                } else {
                    throw new LockedFieldWriteRejection(LOCKED_FIELD_WRITE_MESSAGE);
                }
                continue;
            }
            if (copy[field] !== undefined && copy[field] !== null) {
                if (!key) {
                    throw new Error(`Encryption key unavailable for ${this.tableName}.${field}`);
                }
                try {
                    const { iv, data } = await encryptData(copy[field], key);
                    copy[field] = `ENC:${iv}:${data}`;
                } catch (error) {
                    throw new Error(`Encryption failed for ${this.tableName}.${field}`, { cause: error });
                }
            }
        }
        return copy;
    }

    async decryptProfileNotes(notes: string | null): Promise<string | null> {
        if (this.tableName !== 'patients') throw new Error('Patient projection required');
        const result = await this.decryptItem({ notes });
        if (result.notes !== null && typeof result.notes !== 'string') throw new Error('Invalid notes projection');
        return result.notes;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private async decryptItem(item: any): Promise<any> {
        const key = this.getMasterKey(), session = readProofSession();
        if (!item) return item;
        if (!key) {
            if (this.tableName === 'attachments' && typeof item.data === 'string' && item.data.startsWith('ENC2:')) {
                rememberLockedCiphertext(item, 'data', item.data);
                item.data = LOCKED_DATA_PLACEHOLDER;
            }
            return item;
        }

        const fields = ENCRYPTED_FIELDS[this.tableName];
        if (!fields) return item;

        const encrypted = fields.filter(field => isEncryptedFieldValue(item[field]));
        if (encrypted.length) await Promise.all(encrypted.map(async field => {
            const value = item[field];
            try {
                if (value.startsWith('ENC2:')) {
                    if (this.tableName !== 'attachments' || field !== 'data') throw new Error('Invalid file field');
                    item[field] = await openPatientDocumentFile(value, key);
                    noteDecryptedEnvelope(item.id, field, await sha256Hex(value), session);
                    return;
                }
                const parts = value.split(':');
                if (parts.length !== 3) return;
                const [decrypted, digest] = await Promise.all([decryptData(parts[2], parts[1], key), sha256Hex(value)]);
                if (decrypted === null) {
                    rememberLockedCiphertext(item, field, value);
                    item[field] = LOCKED_DATA_PLACEHOLDER;
                } else {
                    item[field] = decrypted;
                    noteDecryptedEnvelope(item.id, field, digest, session);
                }
            } catch (e) {
                console.error(`Decryption failed for ${this.tableName}.${field}`, e);
                rememberLockedCiphertext(item, field, value);
                item[field] = LOCKED_DATA_PLACEHOLDER;
            }
        }));

        if (this.tableName === 'patients' && item && typeof item === 'object') {
            return revivePatientStructuredFields(item);
        }
        return item;
    }
}

export class ObservationRefusedError extends Error {}

class ObservationTable extends ApiTable<Observation> {
    override async add(item: Observation, options?: ApiAddOptions): Promise<string> {
        const { assertCurrent } = captureApiReadSession(this.getReadSession, options?.signal);
        let body: string;
        try {
            body = JSON.stringify(await this.prepareWritePayload(item));
            assertCurrent();
        } catch (cause) {
            throw new ObservationRefusedError('Observation not sent', { cause });
        }
        const response = await fetch('/api/observations', {
            method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' }, body, signal: options?.signal ?? null,
        });
        const { status } = response;
        const payload: unknown = await response.json().catch(() => null);
        const receipt = isRecord(payload) ? payload : {};
        if ([400, 401, 403, 404, 413, 421, 422].includes(status) || (status === 409 && receipt.code === 'ARCHIVE_REPLACED')) {
            throw new ObservationRefusedError(`Observation refused: ${status}`);
        }
        assertCurrent();
        if (status !== 201 || receipt.id !== item.id || receipt.version !== 1) throw new Error(`Observation not confirmed: ${status}`);
        if (!options?.suppressNotify) notifyDbChange('observations');
        return item.id;
    }
}

class MedicalApiClient {
    private masterKey: CryptoKey | null = null;
    // cancellation only; this signal grants no server authority or key access.
    private sessionReads: AbortController | null = null;

    patients: ApiTable<Patient, PatientAddOptions>;
    ambulatories: ApiTable<Ambulatory>;
    entries: ApiTable<ClinicalEntry>;
    therapies: ApiTable<Therapy>;
    observations: ApiTable<Observation>;
    prostheticPrescriptions: ApiTable<ProstheticPrescription>;
    servicePrescriptions: ApiTable<ServicePrescription>;
    servicePrescriptionItems: ApiTable<ServicePrescriptionItem>;
    serviceCatalogEntries: ApiTable<ServiceCatalogEntry>;
    sissHandoffs: ApiTable<SissHandoffEvent>;
    conversations: ApiTable<Conversation>;
    messages: ApiTable<Message>;
    checkups: ApiTable<Checkup>;
    attachments: ApiTable<Attachment>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    settings: ApiTable<any>;

    constructor() {
        const getKey = () => this.masterKey;
        const getReadSession = () => this.sessionReads?.signal ?? null;
        this.patients = new ApiTable<Patient, PatientAddOptions>('/api/patients', 'patients', getKey, getReadSession);
        this.ambulatories = new ApiTable<Ambulatory>('/api/ambulatories', 'ambulatories', getKey, getReadSession);
        // ... (existing)
        this.entries = new ApiTable<ClinicalEntry>('/api/entries', 'entries', getKey, getReadSession);
        this.therapies = new ApiTable<Therapy>('/api/therapies', 'therapies', getKey, getReadSession);
        this.observations = new ObservationTable('/api/observations', 'observations', getKey, getReadSession);
        this.prostheticPrescriptions = new ApiTable<ProstheticPrescription>('/api/prosthetic-prescriptions', 'prosthetic_prescriptions', getKey, getReadSession);
        this.servicePrescriptions = new ApiTable<ServicePrescription>('/api/service-prescriptions', 'service_prescriptions', getKey, getReadSession);
        this.servicePrescriptionItems = new ApiTable<ServicePrescriptionItem>('/api/service-prescription-items', 'service_prescription_items', getKey, getReadSession);
        this.serviceCatalogEntries = new ApiTable<ServiceCatalogEntry>('/api/service-catalog', 'service_catalog_entries', getKey, getReadSession);
        this.sissHandoffs = new ApiTable<SissHandoffEvent>('/api/siss-handoffs', 'siss_handoff_events', getKey, getReadSession);
        this.conversations = new ApiTable<Conversation>('/api/conversations', 'conversations', getKey, getReadSession);
        this.messages = new ApiTable<Message>('/api/messages', 'messages', getKey, getReadSession);
        this.checkups = new ApiTable<Checkup>('/api/checkups', 'checkups', getKey, getReadSession);
        this.attachments = new ApiTable<Attachment>('/api/attachments', 'attachments', getKey, getReadSession);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        this.settings = new ApiTable<any>('/api/settings', 'settings', getKey, getReadSession);
    }

    async listPatientLookup(options?: { signal?: AbortSignal; rejectAuthUnavailable?: boolean }): Promise<readonly PatientLookupRow[]> {
        return this.patients.fetchList('/api/patients?lookup=true', toPatientLookupRow, toPatientLookupRow, options);
    }

    async correctDiaryEntry(entry: Pick<ClinicalEntry, 'id' | 'patientId'>, changes: {
        version: number; title?: string; content?: string;
    }, signal: AbortSignal): Promise<void> {
        const master = this.masterKey;
        if (!master) throw new Error(LEGACY_REVISION_MESSAGE);
        const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
        const protection = loopback ? await prepareLegacyRevisionProtection({
            patientId: entry.patientId, entryId: entry.id, version: changes.version,
        }, master) : undefined;
        signal.throwIfAborted();
        if (this.masterKey !== master) throw new Error(LEGACY_REVISION_MESSAGE);
        await this.entries.update(entry.id, changes, { signal, legacyRevisionProtection: protection });
    }

    async readEntryRevisions(patientId: string, entryId: string, version: number, afterVersion: number): Promise<EntryRevisionPage> {
        const signal = this.getSessionReadSignal();
        signal.throwIfAborted();
        const key = this.masterKey;
        if (!key) throw new Error('Diary history needs an unlocked archive');
        const response = await fetch(`/api/patients/${encodeURIComponent(patientId)}/entry-revisions/${encodeURIComponent(entryId)}?afterVersion=${afterVersion}`, { signal, cache: 'no-store' });
        if (!response.ok) {
            if (isApiTableAuthUnavailableStatus(response.status)) notifyApiAuthUnavailable(response.status, signal);
            throw new Error('Diary history is unavailable');
        }
        const page: EntryRevisionPage = await response.json();
        if (page.patientId !== patientId || page.entryId !== entryId || page.currentVersion !== version) {
            throw new Error('Diary history changed');
        }
        for (const row of page.revisions) {
            for (const field of ['title', 'content'] as const) {
                const value = row[field];
                if (value === null) continue;
                if (value.startsWith(DIARY_REVISION_PREFIX)) {
                    row[field] = await openLegacyDiaryRevision(value, { patientId, entryId, version: row.version }, field, key)
                        .catch(() => null);
                    continue;
                }
                const [prefix, iv, ciphertext, ...rest] = value.split(':');
                const opened = prefix === 'ENC' && iv && ciphertext && !rest.length
                    ? await decryptData(ciphertext, iv, key) : null;
                row[field] = typeof opened === 'string' ? opened : null;
            }
        }
        signal.throwIfAborted();
        return page;
    }

    async prepareVisitCommit(draft: import('./visit-commit-prepare').VisitDraft) {
        const signal = this.getSessionReadSignal();
        if (!this.masterKey) throw new Error('Sessione bloccata.');
        const snapshot = structuredClone(draft);
        const patient = await this.patients.get(snapshot.patientId, { signal });
        if (!patient) throw new Error('Scheda non disponibile.');
        const { prepareVisitCommit } = await import('./visit-commit-prepare');
        const command = await prepareVisitCommit(snapshot, patient, value => this.sealLocalDraft(value));
        signal.throwIfAborted();
        return command;
    }

    async sealLocalDraft(value: unknown): Promise<string> {
        const signal = this.getSessionReadSignal(); signal.throwIfAborted();
        const key = this.masterKey;
        if (!key) throw new Error('Sessione bloccata.');
        const encrypted = await encryptData(value, key);
        signal.throwIfAborted();
        return `ENC:${encrypted.iv}:${encrypted.data}`;
    }

    /** Seals a document for the patient-document command: name and path as ENC, bytes as ENC2
     * with a per-file key, plus the original the server compares before extraction. */
    async sealPatientDocumentSource(bytes: Uint8Array<ArrayBuffer>, fileName: string) {
        const signal = this.getSessionReadSignal(); signal.throwIfAborted();
        const key = this.masterKey;
        if (!key) throw new Error('Sessione bloccata.');
        const field = async (value: string) => { const sealed = await encryptData(value, key); return `ENC:${sealed.iv}:${sealed.data}`; };
        const [name, path, file] = await Promise.all([field(fileName), field(`uploads/${fileName}`), sealPatientDocumentFile(bytes, key)]);
        // A lock during sealing aborts the work: the per-file key is erased before the caller loses it.
        try { signal.throwIfAborted(); } catch (error) { file.fileKey.fill(0); throw error; }
        return { name, path, data: file.data, fileKey: file.fileKey, original: encodeBase64(bytes) };
    }

    /** Opens the attachment named by an applied receipt with the master key. With the chosen
     * document still in memory it compares the bytes ('matched'); after a reload it can only
     * attest that the attachment opens as a PDF ('opened'). */
    async verifyPatientDocumentAttachment(attachmentId: string, patientId: string, original: Uint8Array | null, signal: AbortSignal): Promise<'matched' | 'opened' | 'failed'> {
        const attachment = await this.attachments.get(attachmentId, { signal });
        signal.throwIfAborted();
        if (!attachment || attachment.patientId !== patientId || typeof attachment.data !== 'string'
            || !attachment.data.startsWith('data:application/pdf;base64,')) return 'failed';
        const opened = decodeBase64(attachment.data.slice('data:application/pdf;base64,'.length));
        try {
            if (opened.subarray(0, 5).some((byte, index) => byte !== '%PDF-'.charCodeAt(index))) return 'failed';
            if (original === null) return 'opened';
            return opened.length === original.length && opened.every((byte, index) => byte === original[index]) ? 'matched' : 'failed';
        } finally { opened.fill(0); }
    }

    async openLocalDraft(value: string): Promise<unknown> {
        const signal = this.getSessionReadSignal(); signal.throwIfAborted();
        const key = this.masterKey;
        const parts = /^ENC:([A-Za-z0-9+/]+=*):([A-Za-z0-9+/]+=*)$/u.exec(value);
        if (!key || !parts) throw new Error('Bozza non decifrabile.');
        const result = await decryptData(parts[2], parts[1], key);
        signal.throwIfAborted();
        return result;
    }

    async assertBackupReadable(artifact: string | Blob, signal?: AbortSignal): Promise<void> {
        const key = this.masterKey;
        await assertBackupReadableWithKey(artifact, key, ENCRYPTED_FIELDS, signal);
        // A lock or key change while the check ran voids its answer.
        if (this.masterKey !== key) throw new BackupRestoreKeyError('Ripristino non avviato: la sessione è stata bloccata durante il controllo. Sblocca e riprova.');
    }

    async countIcd11WithoutReferences(): Promise<number> {
        const signal = this.getSessionReadSignal();
        signal.throwIfAborted();
        const key = this.masterKey;
        if (!key) throw new Error('Archivio bloccato.');
        const response = await fetch('/api/system/icd11-reference-count', { signal, cache: 'no-store' });
        if (!response.ok) throw new Error('Conteggio non disponibile.');
        const { plainCount, encryptedLists }: Icd11ReferenceCountSource = await response.json();
        if (!Number.isSafeInteger(plainCount) || plainCount < 0 || !Array.isArray(encryptedLists)) {
            throw new Error('Conteggio non disponibile.');
        }
        let count = plainCount;
        for (const envelope of encryptedLists) {
            signal.throwIfAborted();
            const [prefix, iv, ciphertext, ...extra] = envelope.split(':');
            if (prefix !== 'ENC' || !iv || !ciphertext || extra.length) throw new Error('Lista diagnosi illeggibile.');
            count += countIcd11WithoutReferences(await decryptData(ciphertext, iv, key));
        }
        signal.throwIfAborted();
        return count;
    }

    async decryptPatientProfileNotes(notes: string | null): Promise<string | null> {
        const signal = this.getSessionReadSignal(); signal.throwIfAborted();
        const result = await this.patients.decryptProfileNotes(notes);
        signal.throwIfAborted(); return result;
    }

    async decryptPatientProfileReviewNotes(notes: string | null): Promise<string | null> {
        const signal = this.getSessionReadSignal(); signal.throwIfAborted();
        const key = this.masterKey;
        if (!key) throw new Error('Sessione bloccata.');
        if (notes === null) return null;
        const parts = /^ENC:([A-Za-z0-9+/]+=*):([A-Za-z0-9+/]+=*)$/u.exec(notes);
        if (!parts) throw new Error('Contenuto della revisione non decifrabile.');
        const value = await decryptData(parts[2], parts[1], key);
        signal.throwIfAborted();
        if (typeof value !== 'string') throw new Error('Contenuto della revisione non decifrabile.');
        return value;
    }

    async decryptPatientProfileReviewRecipient(recipient: Readonly<{ firstName: string; lastName: string }>): Promise<string> {
        const signal = this.getSessionReadSignal(); signal.throwIfAborted();
        if (!this.masterKey) throw new Error('Sessione bloccata.');
        const name = async (stored: string): Promise<string> => {
            // Qualified legacy names can already be plaintext. ENC values must decrypt fully;
            // a locked placeholder or failed ciphertext is never a reviewable recipient.
            const value = stored.startsWith('ENC:') ? await this.decryptPatientProfileReviewNotes(stored) : stored;
            if (!value?.trim() || isLockedDataPlaceholder(value) || value.length > 2048) throw new Error('Destinatario non leggibile.');
            return value;
        };
        const [firstName, lastName] = await Promise.all([name(recipient.firstName), name(recipient.lastName)]);
        signal.throwIfAborted(); return patientDisplayName({ firstName, lastName });
    }

    setKey(key: CryptoKey | null) {
        const previousReads = this.sessionReads;
        this.masterKey = key;
        if (!key) clearReadProofLedger();
        this.sessionReads = key ? new AbortController() : null;
        // runs synchronously before SecurityProvider sends the lock request.
        previousReads?.abort();
    }

    /* a reader created while locked cannot start an HTTP request. */
    getSessionReadSignal(): AbortSignal {
        return this.sessionReads?.signal ?? AbortSignal.abort();
    }

    isKeySet(): boolean {
        return !!this.masterKey;
    }
}

export const db = new MedicalApiClient();

export class ApiConflictError extends Error {
    readonly payload: ApiVersionConflictPayload;

    constructor(payload: ApiVersionConflictPayload) {
        super('Conflitto di modifica: il record e stato aggiornato altrove. Ricarica e riprova.');
        this.name = 'ApiConflictError';
        this.payload = payload;
    }
}

export class BackupRestorePreflightError extends Error {
    readonly preflight: BackupRestorePreflightResult;

    constructor(message: string, preflight: BackupRestorePreflightResult) {
        super(message);
        this.name = 'BackupRestorePreflightError';
        this.preflight = preflight;
    }
}

export async function exportRawDatabase() {
    const response = await fetch('/api/system/backup-restore', { cache: 'no-store' });
    if (!response.ok) {
        throw new Error(`Failed to export backup: ${response.status} ${response.statusText}`);
    }
    return await response.text();
}

/* The server stopped the restore before changing anything; `reason` says why. */
export class BackupRestoreBlockedError extends Error {
    constructor(message: string, readonly reason: string | null) {
        super(message);
        this.name = 'BackupRestoreBlockedError';
    }
}

export type BackupVerification = {
    expectedSnapshot: string;
    sourceChecksum: string;
    createdAt: string | null;
    collections: number;
    records: number;
    excludedRetiredPatients: number;
};

export type PreparedBackupRestore = {
    id: string;
    source: string | Blob;
    verification: BackupVerification;
};

export class BackupRestoreResponseLostError extends Error {
    constructor(cause: unknown) {
        super('Restore response unavailable', { cause });
        this.name = 'BackupRestoreResponseLostError';
    }
}

async function postBackup(url: string, source: string | Blob, failure: string, headers?: Record<string, string>): Promise<Response> {
    const streamLayout = typeof source !== 'string'
        && await source.slice(0, BACKUP_ROWS_HEADER.length + 1).text() === BACKUP_ROWS_HEADER + '\n';
    const body = typeof source === 'string' || streamLayout ? source : await source.text();
    const signal = streamLayout ? db.getSessionReadSignal() : undefined;
    await db.assertBackupReadable(body, signal);
    signal?.throwIfAborted();
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(streamLayout ? { [BACKUP_ROWS_TRANSPORT_HEADER]: BACKUP_ROWS_TRANSPORT } : {}), ...headers },
        body, signal: url === '/api/system/backup-restore/verify' ? signal : undefined,
    }).catch((error: unknown) => {
        if (url === '/api/system/backup-restore') throw new BackupRestoreResponseLostError(error);
        throw error;
    });
    if (response.ok) return response;

    const payload = await response.json().catch(() => null);
    const errorMessage = typeof payload?.error === 'string'
        ? payload.error
        : `${failure}: ${response.status} ${response.statusText}`;
    if (payload?.preflight && typeof payload.preflight === 'object') {
        throw new BackupRestorePreflightError(
            errorMessage,
            payload.preflight as BackupRestorePreflightResult,
        );
    }
    if (response.status === 409 && payload?.code === 'restore_blocked') {
        throw new BackupRestoreBlockedError(errorMessage, typeof payload.reason === 'string' ? payload.reason : null);
    }
    throw new Error(errorMessage);
}

export async function importRawDatabase(decision: PreparedBackupRestore, credential: { pin: string } | { verifier: string }) {
    const response = await postBackup('/api/system/backup-restore', decision.source, 'Restore failed', {
        'x-mediflow-restore-credential': JSON.stringify(credential),
        'x-mediflow-restore-id': decision.id,
        'x-mediflow-restore-snapshot': decision.verification.expectedSnapshot,
        'x-mediflow-restore-source-checksum': decision.verification.sourceChecksum,
        'x-mediflow-restore-confirmation': 'RIPRISTINA',
    });
    const result = await response.json().catch((error: unknown) => {
        throw new BackupRestoreResponseLostError(error);
    });
    return { excludedRetiredPatients: readExcludedRetiredPatients(result?.receipt?.excludedRetiredPatients) };
}

function readExcludedRetiredPatients(value: unknown): number {
    if (value === undefined) return 0;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new Error('Conteggio dei fascicoli esclusi non valido.');
    }
    return value;
}

/* Same key check and preflight as a restore, through a route that cannot write. */
export async function verifyRawDatabase(source: string | Blob): Promise<BackupVerification> {
    const response = await postBackup('/api/system/backup-restore/verify', source, 'Verify failed');
    const payload = await response.json() as { expectedSnapshot?: unknown; sourceChecksum?: unknown; createdAt?: unknown; collections?: unknown; counts?: unknown; excludedRetiredPatients?: unknown };
    const { expectedSnapshot, sourceChecksum } = payload;
    const digest = /^[a-f0-9]{64}$/u;
    if (typeof expectedSnapshot !== 'string' || !digest.test(expectedSnapshot)
        || typeof sourceChecksum !== 'string' || !digest.test(sourceChecksum)) {
        throw new Error('Verifica del file incompleta.');
    }
    const counts = payload.counts && typeof payload.counts === 'object' ? Object.values(payload.counts as Record<string, unknown>) : [];
    return {
        expectedSnapshot,
        sourceChecksum,
        createdAt: typeof payload.createdAt === 'string' ? payload.createdAt : null,
        collections: Array.isArray(payload.collections) ? payload.collections.length : 0,
        excludedRetiredPatients: readExcludedRetiredPatients(payload.excludedRetiredPatients),
        records: counts.reduce<number>((total, count) => total + (typeof count === 'number' ? count : 0), 0),
    };
}

export interface Conversation {
    id: string;
    title: string;
    isArchived?: boolean;
    isDeleted?: boolean;
    updatedAt: Date;
    createdAt: Date;
}

export interface Message {
    id: string;
    conversationId: string;
    role: string;
    content: string;
    attachmentType?: string;
    attachmentBase64?: string;
    createdAt: Date;
    metadata?: string;
}

export interface Checkup {
    id: string;
    patientId: string;
    date: Date;
    title: string;
    type?: 'blood_pressure' | 'weight' | 'glycemia' | 'sp02' | 'heart_rate' | 'adl' | 'iadl' | 'tinetti' | 'pain';
    value?: number;
    maxValue?: number;
    unit?: string;
    notes?: string;
    status?: 'pending' | 'completed' | 'cancelled';
    source?: 'manual' | 'ai_suggestion';
    createdAt: Date;
    version?: number;
    updatedAt?: Date;
    deletedAt?: Date | null;
    deletionReason?: string | null;
}

export interface Observation {
    id: string;
    patientId: string;
    codeSystem: 'LOINC';
    code: string;
    display: string;
    unitSystem: 'UCUM';
    unitCode: string;
    value: number | string;
    notes?: string;
    // S6: range di riferimento. refLow/refHigh confrontabili solo se numerici;
    // refText per il range grezzo/qualitativo. Non PHI, non cifrati.
    refLow?: string | null;
    refHigh?: string | null;
    refText?: string | null;
    servicePrescriptionItemId?: string | null;
    observedAt: Date;
    source?: 'manual' | 'ai_suggestion';
    createdAt: Date;
    version?: number;
    updatedAt?: Date;
    deletedAt?: Date | null;
    deletionReason?: string | null;
}

export interface Attachment {
    currentness?: AttachmentCurrentness; // Present on Web reads; absent on create input.
    id: string;
    patientId: string;
    name: string;
    type: string; // MIME type
    size: number; // Bytes
    path: string;
    data?: string; // Base64 content for storage
    summarySnapshot?: string;
    parseEvidenceArtifactSnapshot?: string;
    ocrQueueState?: DocumentOcrQueueState;
    ocrQueueReason?: HostDocumentOcrQueueReason;
    ocrQueueUpdatedAt?: Date;
    // Artifact deterministico senza PHI (hash + enum), scritto lato server dal replay.
    ocrReplayArtifactSnapshot?: string;
    createdAt: Date;
}

export type ProstheticPrescriptionStatus = 'draft' | 'prescribed' | 'submitted' | 'authorized' | 'delivered' | 'tested' | 'cancelled';

export type ProstheticPrescriptionCategory = 'standard' | 'oxygen' | 'repair' | 'replacement' | 'trial' | 'other';

export interface ProstheticPrescription {
    sourceEntryId?: string | null;
    catalogSelection?: ProstheticsCatalogSelection;
    catalogSnapshot?: ProstheticsSnapshot | null;
    id: string;
    patientId: string;
    prescribedAt: Date;
    status: ProstheticPrescriptionStatus;
    category: ProstheticPrescriptionCategory;
    isoCode?: string;
    description: string;
    measures?: string;
    clinicalReason?: string;
    regionalPrescriptionId?: string;
    supplier?: string;
    collaudoAt?: Date;
    collaudoOutcome?: string;
    source: 'manual' | 'document_review';
    documentRefs?: string;
    notes?: string;
    version: number;
    createdAt: Date;
    updatedAt?: Date;
}

export type ServicePrescriptionStatus = 'prescribed' | 'booked' | 'performed' | 'report_received' | 'cancelled';

export type ServicePrescriptionCategory = 'lab' | 'imaging' | 'visit' | 'rehab' | 'screening' | 'procedure' | 'other';

export type ServicePrescriptionPriority = 'U' | 'B' | 'D' | 'P' | 'routine' | 'unknown';

export interface ServicePrescription {
    id: string;
    patientId: string;
    prescribedAt: Date;
    status: ServicePrescriptionStatus;
    category: ServicePrescriptionCategory;
    priority?: ServicePrescriptionPriority;
    codeSystem?: string;
    serviceCode?: string;
    serviceName: string;
    clinicalQuestion?: string;
    provider?: string;
    scheduledAt?: Date;
    performedAt?: Date;
    reportReceivedAt?: Date;
    outcomeNote?: string;
    requestReference?: string;
    source: 'manual' | 'document_review' | 'legacy_therapy_cleanup';
    documentRefs?: string;
    notes?: string;
    version: number;
    createdAt: Date;
    updatedAt?: Date;
}

export type ServicePrescriptionItemMatchStatus = 'unmatched' | 'candidate' | 'matched' | 'manual' | 'not_found';

export interface ServicePrescriptionItem {
    id: string;
    patientId: string;
    prescriptionId: string;
    ordinal: number;
    status: ServicePrescriptionStatus;
    category?: ServicePrescriptionCategory;
    codeSystem?: string;
    serviceCode?: string;
    serviceName: string;
    catalogEntryId?: string;
    catalogDisplayName?: string;
    matchStatus: ServicePrescriptionItemMatchStatus;
    confidence?: 'high' | 'medium' | 'low';
    evidence?: string;
    notes?: string;
    scheduledAt?: Date;
    performedAt?: Date;
    reportReceivedAt?: Date;
    outcomeNote?: string;
    reportDocumentIds?: string[];
    version: number;
    createdAt: Date;
    updatedAt?: Date;
}

export interface ServiceCatalogEntry {
    id: string;
    codeSystem: string;
    serviceCode: string;
    displayName: string;
    category: ServicePrescriptionCategory;
    branchCode?: string;
    synonyms?: string;
    source: string;
    version?: string;
    active: boolean;
    importedAt?: Date;
    updatedAt?: Date;
}

export interface AifaDrug {
    aic: string;
    name: string;
    activePrinciple?: string;
    company?: string;
    packaging?: string;
    class?: string;
    price?: number;
    atc?: string;
    updatedAt?: Date;
}

export interface Therapy {
    sourceEntryId?: string | null;
    id: string;
    patientId: string;
    drugName: string;
    aic?: string;
    atc?: string;
    activePrinciple?: string;
    dosage: string;
    motivation?: string;
    diagnosisCode?: string | null;
    diagnosisName?: string | null;
    status: 'active' | 'unverified' | 'suspended' | 'completed';
    startDate: Date | null;
    reportedOn?: string | null;
    reportSource?: string | null;
    endDate?: Date | null;
    createdAt: Date;
    updatedAt?: Date;
    version?: number;
    deletedAt?: Date | null;
    deletionReason?: string | null;
}
