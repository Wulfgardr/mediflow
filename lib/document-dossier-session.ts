import { visitSubject, hasNegation } from './domain/documents/clinical-context-lexicon';
import { doubtfulDiagnosis } from './domain/documents/dossier-import';
import { isDictation } from './clinical-attestation';
import { ReportWaitChangedError } from './attachment-collection-client';
import { isRecord } from './is-record';
import {
    DOSSIER_FACT_TARGET, DOSSIER_SCHEMA_VERSION, classifyDossierSource, collectDossierPatientNames, collectDossierTaxCodes,
    currentPresence, diagnosisName, decideByPhysician, dossierFactBlockers, dossierFactFingerprint, dossierFactRef, dossierResidualSegments, dossierServiceItems, evaluateDossierCoverage, evaluateDossierGroupIdentity,
    extractDossierCandidates, findExplicitDocumentDate, isWrittenOutcome, latestAppliedOutcome, preservationIsCurrent, readDossierRecord, reconcileDossierFacts,
    patientNameWords, resolveDossierText, splitDossierUnits, validIsoDate, writeDossierRecordIntoSnapshot,
    type DossierAppliedEntry, type DossierCoverage, type DossierCurrentRecords, type DossierExtraction, type DossierFact,
    type DossierFactAssessment, type DossierHostExtraction, type DossierIdentityEvaluation, type DossierRecord, type DossierResidualSegment,
    type DossierSourceClassification, type DossierTaxCodeEvidence, type DossierWriteClaim,
} from './domain/documents/dossier-import';
import { cdaDossierFacts, cdaFactIsSupported, dossierCdaReferences } from './domain/documents/dossier-cda-facts';
import { readDossierPrescription, type DossierPrescriptionRead } from './domain/documents/dossier-prescription';
import { cdaIdentityBlock, withCdaTaxCodes } from './domain/documents/dossier-cda-identity';
import { cdaFactEvidenceSchema, cdaForDossier, cdaSupersedes, type DossierCda } from './domain/documents/pdf-cda-source';
import { DOSSIER_ADMISSION_LABEL, dossierIdentityText, dossierSeparatedPageMatches, evaluateDossierAdmission, type DossierAdmission, type DossierSeparationReceipt } from './domain/documents/dossier-admission';
import { readDossierStepMap } from './domain/documents/dossier-step-map';
import type { DocumentDecisionClassification } from './domain/documents/document-decision';
import { dossierServiceItemCategory, stableFactId, preparedBulkDecisions, preparedDossierFacts, preparedPatientGroup, preparedPatientLabel, dossierFieldRecheck, type PreparedExtraction, type PreparedFactsInput, type PreparedPatient } from './domain/documents/dossier-prepared';
import { sameClinicalText, sameDay, sameDosage, sameOptional } from './domain/documents/dossier-clinical-equality';
import { UNREADABLE_LIST } from './encrypted-list';
import { dossierReview, type DossierAcquisitionReceipt } from './domain/documents/dossier-acquisition';
export type { DossierAcquisitionReceipt, DossierAcquisitionItem } from './domain/documents/dossier-acquisition';

type AcquisitionTarget = { patientId: string; attachmentId: string; signal: AbortSignal };

export async function loadDossierAcquisition(ports: DossierPorts, input: AcquisitionTarget) {
    return ports.acquisition?.load({ patientId: input.patientId, attachmentId: input.attachmentId },
        AbortSignal.any([ports.sessionSignal(), input.signal])) ?? null;
}

export async function withdrawDossierAcquisition(ports: DossierPorts, input: AcquisitionTarget & { itemId?: string }) {
    return ports.acquisition?.withdraw({ patientId: input.patientId, attachmentId: input.attachmentId, itemId: input.itemId },
        AbortSignal.any([ports.sessionSignal(), input.signal])) ?? null;
}

export async function readDossierAcquisitionSource(ports: DossierSourcePorts, input: AcquisitionTarget & { sourceSha256: string }) {
    const signal = AbortSignal.any([ports.sessionSignal(), input.signal]);
    signal.throwIfAborted();
    const bytes = await ports.readAttachmentBytes(input.attachmentId, input.patientId, signal);
    if (!bytes) return undefined;
    try {
        const digest = await ports.sha256(bytes);
        signal.throwIfAborted();
        if (digest === input.sourceSha256) return bytes;
    } catch (error) {
        bytes.fill(0);
        throw error;
    }
    bytes.fill(0);
    return null;
}


// Porte: la facade cifrata in produzione, un archivio sintetico nei test

export type DossierCurrentness = Readonly<{ sourceRef: string; revision: number; freshnessEpoch: number }>;

export interface DossierAttachmentMeta {
    id: string; patientId: string; name: string; size: number; type: string;
    parseEvidenceArtifactSnapshot?: string; currentness?: DossierCurrentness;
    /** Artefatto presente ma non decifrabile con la chiave corrente: blocca la deduplica. */
    artifactUnreadable?: boolean;
}

export type DossierDiagnosis = { attestation?: import('./clinical-attestation').Attestation; code: string; description: string; system: string; date: string };
export interface DossierPatient { id: string; firstName: string; lastName: string; taxCode: string; birthDate?: string; version?: number;
    diagnoses: readonly Readonly<DossierDiagnosis>[] | null; exemptions: readonly string[] | null }
export type DossierPatientCode = { diagnosis: DossierDiagnosis } | { exemption: string };

export type DossierRecordTable = 'therapies' | 'observations' | 'entries' | 'service_prescriptions' | 'service_prescription_items' | 'prosthetic_prescriptions';

export class DossierWriteRejected extends Error {
    constructor(readonly status: number | null, message = 'Write rejected') { super(message); }
}
export class DossierVersionConflict extends Error { constructor() { super('Version conflict'); } }
export class DossierListUnreadable extends Error { constructor(readonly field: 'diagnoses' | 'exemptions') { super(`Unreadable ${field}`); } }
export type DossierSourcePorts = Pick<DossierPorts, 'sessionSignal' | 'readAttachmentBytes' | 'sha256'>;
export type DossierCloses = Readonly<Record<string, readonly { id: string; version: number }[]>>;
export class DossierCollectionChanged extends Error { constructor() { super('Attachment collection changed'); } }

export interface DossierPorts {
    sessionSignal(): AbortSignal;
    acquisition?: {
        load(target: Omit<AcquisitionTarget, 'signal'>, signal: AbortSignal): Promise<DossierAcquisitionReceipt | null>;
        withdraw(target: Omit<AcquisitionTarget, 'signal'> & { itemId?: string }, signal: AbortSignal): Promise<DossierAcquisitionReceipt | null>;
        run(input: Omit<AcquisitionTarget, 'signal'> & { fileName: string; sourceSha256: string; bytes: Uint8Array; expected: DossierCurrentness },
            signal: AbortSignal): Promise<DossierAcquisitionReceipt | null>;
    };
    icd11Title?(code: string, signal: AbortSignal): Promise<string | null>;
    renderSeparation?(bytes: Uint8Array, pages: readonly (readonly number[])[], signal: AbortSignal): Promise<Uint8Array[] | null>;
    extract(bytes: Uint8Array, signal: AbortSignal): Promise<DossierHostExtraction | { status: 'busy' }>;
    sha256(bytes: Uint8Array): Promise<string>;
    physicianTaxCode?(signal: AbortSignal): Promise<string | null>;
    listPatients(signal: AbortSignal): Promise<DossierPatient[]>;
    getPatient(id: string, signal: AbortSignal): Promise<DossierPatient | undefined>;
    appendPatientCode(id: string, version: number, code: DossierPatientCode): Promise<void>;
    listAttachments(patientId: string, signal: AbortSignal): Promise<DossierAttachmentMeta[]>;
    /** Byte originali decifrati dell'allegato, o null se non leggibili. */
    readAttachmentBytes(id: string, patientId: string, signal: AbortSignal): Promise<Uint8Array | null>;
    /** D-04 con vista della collezione osservata. Lancia DossierCollectionChanged se è cambiata. */
    createAttachment(input: { id: string; patientId: string; name: string; type: string; size: number; bytes: Uint8Array;
        parseEvidenceArtifactSnapshot: string }, seen: readonly DossierAttachmentMeta[], closes?: DossierCloses[string]): Promise<void>;
    /** D-02 con CAS della currentness. Lancia DossierVersionConflict se è cambiata. */
    updateArtifact(attachment: DossierAttachmentMeta, snapshot: string): Promise<void>;
    measureCreate(input: { name: string; type: string; bytes: Uint8Array; parseEvidenceArtifactSnapshot: string }): Promise<{ original: number; artifact: number; request: number }>;
    measureArtifact(snapshot: string): Promise<number>;
    /** Rilettura dalla lista del paziente: le route di creazione non espongono GET per id. */
    getRecord(table: DossierRecordTable, id: string, patientId: string, signal: AbortSignal): Promise<Record<string, unknown> | undefined>;
    createRecord(table: DossierRecordTable, record: Record<string, unknown>): Promise<void>;
    currentRecords(patientId: string, signal: AbortSignal): Promise<DossierCurrentRecords>;
    exemptionCodes(signal: AbortSignal): Promise<ReadonlySet<string>>;
    confirmTherapy(record: Record<string, unknown>, signal: AbortSignal): Promise<string>;
    newId(): string;
    now(): Date;
    limits: { createRequestBytes: number; updateRequestBytes: number };
}

// Inventario

/** Ciò che la provenienza dichiara del file prima di leggerlo: la categoria scritta nel nome dalla fonte. */
export interface DossierSourceHints {
    categoryLabel: string;
    classification?: DocumentDecisionClassification;
}

export interface DossierInputFile {
    name: string; size: number; type: string; relativePath: string; lastModified: number;
    hints?: DossierSourceHints;
    /** Set only by the first-visit recorder: the text is a reviewed visit transcript, read with the spoken identity forms. */
    origin?: 'visit-transcript';
    read(): Promise<Uint8Array>;
}

export type DossierBlockedAdmission = Exclude<DossierAdmission, { status: 'admitted' | 'unverified' }>;

export type DossierSourceStatus = 'ready' | 'duplicate_in_selection' | 'already_imported' | 'excluded' | 'blocked' | 'unreadable' | 'unsupported_format';

export interface DossierDraftSource {
    key: string;
    group: string;
    relativePath: string;
    fileName: string;
    size: number;
    sha256: string;
    classification: DossierSourceClassification;
    extraction: DossierExtraction;
    cda?: DossierCda;
    prescription?: DossierPrescriptionRead;
    text: string | null;
    taxCodes: DossierTaxCodeEvidence[];
    patientNames: string[][];
    confirmedUncertainCodes?: string[];
    documentDate: DossierRecord['documentDate'];
    facts: DossierFact[];
    classificationResult: DossierRecord['classification'];
    categoryLabel?: string;
    status: DossierSourceStatus;
    duplicateOf?: string;
    admission?: DossierBlockedAdmission;
    unverifiedIdentity?: 'pending' | 'confirmed';
    separation?: DossierSeparationReceipt;
    file: DossierInputFile;
    /** Corrispondenza nell'estrazione preparata, per sha256 (ADR 0176). */
    prepared?: { patient: PreparedPatient | null; patientLabel: string; groupLabel?: string; notes: string[]; facts: number };
}

/** `declaredTaxCode`: codice fiscale dichiarato dalla provenienza della selezione; una scheda con un altro codice blocca il gruppo. */
export interface DossierDraftGroup { physicianTaxCode?: string | null; declaredTaxCode?: string; key: string; sources: DossierDraftSource[] }

export class DossierAbortedError extends Error { constructor() { super('Operazione interrotta: sessione bloccata o contesto cambiato.'); } }

function assertLive(signal: AbortSignal, isCurrent: () => boolean) {
    if (signal.aborted || !isCurrent()) throw new DossierAbortedError();
}

function groupKeyOf(relativePath: string): string {
    const parts = relativePath.split('/').filter(Boolean);
    // Primo livello sotto la cartella scelta. Un nome non decide mai il paziente.
    return parts.length > 2 ? parts[1] : '.';
}

async function extractWithRetry(ports: Pick<DossierPorts, 'extract'>, bytes: Uint8Array, signal: AbortSignal): Promise<DossierHostExtraction> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const outcome = await ports.extract(bytes, signal);
        if (outcome.status !== 'busy') return outcome;
    }
    return { status: 'failed', detail: 'admission_unavailable' };
}

export async function readAdmittedDossierDraft(ports: DossierPorts, source: DossierDraftSource, signal: AbortSignal): Promise<Uint8Array> {
    if (source.status !== 'ready' || source.admission || source.unverifiedIdentity || separatedFiles.has(source.file)) throw new Error('Il documento non è disponibile per la creazione della scheda.');
    const bytes = await source.file.read();
    try {
        signal.throwIfAborted();
        const admission = await inspectDossierAdmission(ports, { bytes, sha256: source.sha256, fileName: source.fileName, signal });
        signal.throwIfAborted();
        if (admission.status !== 'admitted') throw new DossierAdmissionBlocked(admission);
        return bytes;
    } catch (error) {
        bytes.fill(0);
        throw error;
    }
}

export async function inspectDossierAdmission(ports: DossierPorts,
    input: { bytes: Uint8Array; sha256: string; fileName: string; signal: AbortSignal },
): Promise<DossierAdmission> {
    const { bytes, sha256, fileName, signal } = input;
    signal.throwIfAborted();
    if (await ports.sha256(bytes) !== sha256) return { status: 'blocked', code: 'source_changed' };
    const host = await extractWithRetry(ports, bytes, signal);
    const physicianTaxCode = await ports.physicianTaxCode?.(signal);
    return evaluateDossierAdmission(host, sha256, fileName, physicianTaxCode);
}

type SeparatedFile = { receipt: DossierSeparationReceipt; patientCode: string };
const separatedFiles = new WeakMap<DossierInputFile, SeparatedFile>();

export async function confirmDossierSeparation(ports: DossierPorts, input: {
    source: DossierDraftSource; confirmed: boolean; signal: AbortSignal; isCurrent: () => boolean;
}): Promise<readonly DossierInputFile[]> {
    const { source, signal, isCurrent } = input;
    if (!input.confirmed) throw new Error('Conferma la separazione.');
    const guard = guardOf(signal, isCurrent);
    const bytes = await boundary(guard, () => source.file.read());
    let originals: Uint8Array[] | null = null;
    let completed = false;
    try {
        if (await ports.sha256(bytes) !== source.sha256) throw new DossierAdmissionBlocked({ status: 'blocked', code: 'source_changed' });
        const host = await boundary(guard, () => extractWithRetry(ports, bytes, signal));
        const physicianCode = await boundary(guard, () => ports.physicianTaxCode?.(signal) ?? Promise.resolve(null));
        const admission = evaluateDossierAdmission(host, source.sha256, source.fileName, physicianCode);
        if (admission.status === 'admitted' || admission.code !== 'separation_required'
            || JSON.stringify(admission) !== JSON.stringify(source.admission)) throw new DossierAdmissionBlocked({ status: 'blocked', code: 'source_changed' });
        const { assignments } = admission;
        const patients = await boundary(guard, () => ports.listPatients(signal));
        originals = await boundary(guard, () => ports.renderSeparation?.(bytes, assignments.map(item => item.pages), signal) ?? Promise.resolve(null));
        if (!originals || originals.length !== assignments.length) throw new DossierAdmissionBlocked({ status: 'blocked', code: 'separate_originals_required' });
        const result: DossierInputFile[] = [];
        const confirmedAt = ports.now().toISOString();
        for (const [index, original] of originals.entries()) {
            const { patientCode, pages } = assignments[index];
            const name = `Pagine ${pages.join('-')}.pdf`;
            const digest = await boundary(guard, () => ports.sha256(original));
            const extracted = await boundary(guard, () => extractWithRetry(ports, original, signal));
            const map = readDossierStepMap(extracted.stepMap, digest);
            if (extracted.status !== 'extracted' || extracted.cda || map?.kind !== 'paged' || map.coverage === 'partial'
                || map.pages.length !== pages.length || evaluateDossierAdmission(extracted, digest, name, physicianCode).status !== 'admitted'
                || map.pages.some(page => !dossierSeparatedPageMatches(page, patientCode, physicianCode))) {
                throw new DossierAdmissionBlocked({ status: 'blocked', code: 'separate_originals_required' });
            }
            if (!uniqueSeparatedPatient(patientCode, dossierIdentityText(extracted, digest), patients)) {
                throw new DossierAdmissionBlocked({ status: 'blocked', code: 'separation_identity' });
            }
            const receipt = { parentSha256: source.sha256, parentPages: pages, confirmedAt };
            const file: DossierInputFile = { name, relativePath: name, size: original.byteLength, type: 'application/pdf', lastModified: 0,
                read: async () => new Uint8Array(original) };
            separatedFiles.set(file, { receipt, patientCode });
            result.push(file);
        }
        completed = true;
        return result;
    } finally {
        bytes.fill(0);
        if (!completed) originals?.forEach(original => original.fill(0));
    }
}

function uniqueSeparatedPatient(patientCode: string, text: string, patients: readonly DossierPatient[]): DossierPatient | undefined {
    const matches = patients.filter(patient => patient.taxCode.trim().toUpperCase() === patientCode);
    const codes = collectDossierTaxCodes(text);
    const names = collectDossierPatientNames(text);
    if (matches.length !== 1 || !codes.some(code => code.role === 'patient_cf' && code.checksumValid && code.value === patientCode)
        || names.some(name => name.toSorted().join(' ') !== patientNameWords(matches[0]).sort().join(' '))) return undefined;
    return evaluateDossierGroupIdentity([{ taxCodes: codes, patientNames: names }], matches, matches[0].id).blocking ? undefined : matches[0];
}

export async function buildDossierInventory(
    ports: DossierPorts, files: readonly DossierInputFile[],
    options: {
        signal: AbortSignal; isCurrent: () => boolean; onProgress?: (done: number, total: number) => void; prepared?: PreparedExtraction | null;
        declaredTaxCode?: string; skipImportedFor?: string;
    },
): Promise<DossierDraftGroup[]> {
    const { signal, isCurrent } = options;
    const preparedSources = new Map((options.prepared?.sources ?? []).map((source) => [source.sha256, source]));
    const icd11Checks: Record<string, NonNullable<PreparedFactsInput['icd11Checks']>[string]> = Object.create(null);
    const physicianTaxCode = await ports.physicianTaxCode?.(signal) ?? null;
    const exemptionCodes = await ports.exemptionCodes(signal);
    const imported = options.skipImportedFor ? await dossierImportedShas(ports, options.skipImportedFor, signal) : new Set<string>();
    assertLive(signal, isCurrent);
    const sources: DossierDraftSource[] = [];
    const firstBySha = new Map<string, string>();
    for (const [index, file] of files.entries()) {
        assertLive(signal, isCurrent);
        const key = `s${index + 1}`;
        let bytes: Uint8Array;
        try { bytes = await file.read(); } catch {
            sources.push({ key, group: groupKeyOf(file.relativePath), relativePath: file.relativePath, fileName: file.name, size: file.size, sha256: '',
                classification: { kind: 'unknown', mediaType: file.type || 'application/octet-stream', extractable: false, reason: 'File non leggibile dal browser.' },
                extraction: { state: 'not_extracted', reason: 'unknown' }, text: null, taxCodes: [], patientNames: [], documentDate: null, facts: [],
                classificationResult: 'unknown', status: 'unreadable', file });
            continue;
        }
        assertLive(signal, isCurrent);
        const sha256 = await ports.sha256(bytes);
        const classification = classifyDossierSource({ name: file.name, size: bytes.byteLength, declaredType: file.type, head: bytes.subarray(0, 16) });
        const declaredClass = file.origin === 'visit-transcript' ? 'visit_transcript' : file.hints?.classification;
        const hinted = file.hints ? { categoryLabel: file.hints.categoryLabel } : {};
        if (imported.has(sha256)) {
            bytes.fill(0);
            const named = findExplicitDocumentDate('', file.name);
            sources.push({ key, group: groupKeyOf(file.relativePath), relativePath: file.relativePath, fileName: file.name, size: file.size, sha256,
                classification, extraction: { state: 'not_extracted', reason: classification.kind }, text: null, taxCodes: [], patientNames: [],
                documentDate: named ? { value: named.date, source: named.source } : null,
                facts: [], classificationResult: declaredClass ?? 'unknown', ...hinted, status: 'already_imported', file });
            options.onProgress?.(index + 1, files.length);
            continue;
        }
        const duplicateOf = firstBySha.get(sha256);
        const refusedText = classification.kind === 'text' && !classification.extractable;
        // Solo una fonte ammessa rappresenta i suoi byte: un TXT rifiutato non deve nascondere una copia leggibile.
        if (!duplicateOf && !refusedText) firstBySha.set(sha256, key);
        if (refusedText) {
            bytes.fill(0);
            sources.push({ key, group: groupKeyOf(file.relativePath), relativePath: file.relativePath, fileName: file.name, size: file.size, sha256,
                classification, extraction: { state: 'not_extracted', reason: 'text' }, text: null, taxCodes: [], patientNames: [], documentDate: null,
                facts: [], classificationResult: 'unknown', status: duplicateOf ? 'duplicate_in_selection' : 'unsupported_format',
                ...(duplicateOf ? { duplicateOf } : {}), file });
            options.onProgress?.(index + 1, files.length);
            continue;
        }
        let extraction: DossierExtraction = { state: 'not_extracted', reason: classification.kind };
        let text: string | null = null;
        let cda: DossierCda | undefined;
        let host: DossierHostExtraction | undefined;
        try {
            if (!duplicateOf) host = await extractWithRetry(ports, bytes, signal);
        } finally { bytes.fill(0); }
        assertLive(signal, isCurrent);
        const admission = host ? evaluateDossierAdmission(host, sha256, file.name, physicianTaxCode) : { status: 'admitted' as const };
        if (admission.status !== 'admitted' && admission.status !== 'unverified') {
            sources.push({ key, group: groupKeyOf(file.relativePath), relativePath: file.relativePath, fileName: file.name, size: file.size, sha256,
                classification, extraction, text: null, taxCodes: [], patientNames: [], documentDate: null, facts: [],
                classificationResult: 'unknown', status: admission.status, admission, file });
            options.onProgress?.(index + 1, files.length);
            continue;
        }
        if (host && classification.extractable) {
            extraction = await toDossierExtraction(ports, host, sha256, 'parse_bundle');
            if (host.status === 'extracted' && extraction.state === 'extracted') text = host.markdown;
            cda = cdaForDossier(host.cda, sha256, file.name, text);
        }
        const date = text ? findExplicitDocumentDate(text, file.name) : findExplicitDocumentDate('', file.name);
        const prescription = !duplicateOf && classification.kind === 'pdf' && !cda ? prescriptionFromExtraction(extraction) : undefined;
        const identityText = host && text ? dossierIdentityText(host, sha256) : '';
        const taxCodes = withPrescriptionTaxCodes(prescription, withCdaTaxCodes(cda, collectDossierTaxCodes(identityText)), extraction);
        const patientNames = collectDossierPatientNames(identityText);
        const cdaBlocked = cdaIdentityBlock([{ cda, taxCodes, patientNames }], [], null, physicianTaxCode);
        const units = extraction.state === 'extracted' ? extraction.units : [];
        const hasPrescriptionRows = prescription?.status === 'recognized';
        const candidates = !hasPrescriptionRows && !cdaBlocked && text && units.length
            ? extractDossierCandidates({ fileName: file.name, text, units, documentDate: date?.date ?? null, exemptionCodes,
                classification: declaredClass })
            : { facts: [], classification: declaredClass ?? 'unknown' };
        const match = duplicateOf || cdaBlocked || hasPrescriptionRows ? undefined : preparedSources.get(sha256);
        let patientGroup: ReturnType<typeof preparedPatientGroup> = null;
        let facts = candidates.facts;
        let prepared: DossierDraftSource['prepared'];
        let preparedDate: string | null = null;
        if (match) {
            for (const { values } of match.facts) {
                const code = values.proposedCode;
                if (cda || !code || !ports.icd11Title || Object.hasOwn(icd11Checks, code)) continue;
                const title = await ports.icd11Title(code, signal).catch(() => undefined);
                assertLive(signal, isCurrent);
                icd11Checks[code] = title ? { title } : title === null ? 'not_found' : 'unavailable';
            }
            const merged = preparedDossierFacts({ source: match, text, units,
                documentDate: date?.date ?? null, parserFacts: candidates.facts, now: ports.now(), icd11Checks });
            const mergedIds = new Set(merged.facts.map(({ factId }) => factId));
            facts = cda ? [...merged.facts, ...candidates.facts.filter(({ factId }) => !mergedIds.has(factId))] : merged.facts;
            if (!cda) {
                preparedDate = merged.documentDate;
                patientGroup = preparedPatientGroup(match.patient, text);
                const label = preparedPatientLabel(match.patient);
                prepared = { patient: match.patient, patientLabel: label, ...(patientGroup?.label ? { groupLabel: patientGroup.label } : {}), facts: merged.facts.filter((fact) => fact.origin === 'prepared').length,
                    notes: label && !patientGroup ? [...merged.notes, 'Il paziente proposto dall’estrazione non è scritto nel documento: la fonte non viene raggruppata sotto di lui.'] : merged.notes };
            }
        }
        if (cda) {
            facts = cdaBlocked ? [] : cdaDossierFacts(cda, extraction.stepMap, text, units, facts);
            const preparedFacts = facts.filter((fact) => fact.origin === 'prepared').length;
            if (preparedFacts) prepared = { patient: null, patientLabel: '', facts: preparedFacts, notes: [] };
        }
        if (prescription?.status === 'excluded') facts = facts.filter((fact) => fact.kind !== 'service_prescription');
        const documentDate = date ? { value: date.date, source: date.source } : preparedDate ? { value: preparedDate, source: 'text' as const } : null;
        const separated = separatedFiles.get(file);
        const group = separated ? `separato:${sha256}` : patientGroup ? patientGroup.key ?? `nome:${key}` : groupKeyOf(file.relativePath);
        sources.push({ key, group, relativePath: file.relativePath, fileName: file.name, size: file.size, sha256,
            classification, extraction, ...(cda ? { cda } : {}), ...(prescription ? { prescription } : {}), text, taxCodes, patientNames, documentDate,
            facts, classificationResult: candidates.classification, ...hinted,
            status: duplicateOf ? 'duplicate_in_selection' : 'ready', ...(duplicateOf ? { duplicateOf } : {}), ...(prepared ? { prepared } : {}), ...(separated ? { separation: separated.receipt } : {}),
            ...(admission.status === 'unverified' ? { unverifiedIdentity: 'pending' as const } : {}), file });
        options.onProgress?.(index + 1, files.length);
    }
    const groups = new Map<string, DossierDraftSource[]>();
    for (const source of sources) groups.set(source.group, [...(groups.get(source.group) ?? []), source]);
    const declared = options.declaredTaxCode ? { declaredTaxCode: options.declaredTaxCode } : {};
    return [...groups.entries()].map(([key, items]) => ({ key, sources: items, physicianTaxCode, ...declared }));
}

async function toDossierExtraction(ports: DossierPorts, host: DossierHostExtraction, sourceSha256: string,
    location: 'parse_bundle' | 'inline'): Promise<Exclude<DossierExtraction, { state: 'not_extracted' }>> {
    const stepMap = readDossierStepMap(host.stepMap, sourceSha256);
    const map = { ...(stepMap ? { stepMap } : {}),
        ...(host.prescriptionProfiles ? { prescriptionProfiles: host.prescriptionProfiles } : {}) };
    if (host.status === 'failed') return { state: 'failed', detail: host.detail, ...map };
    const text = host.markdown;
    if (!text.trim()) return { state: 'failed', detail: 'empty_extraction', ...map };
    const ocrPages = host.ocr?.pageCount ?? null;
    const pageCount = stepMap?.kind === 'paged' ? stepMap.pages.length : ocrPages;
    const { units, unitBasis } = splitDossierUnits(text, ocrPages);
    return { state: 'extracted', engine: host.ocr ? 'anydoc_ocr' : 'anydoc', pageCount, ocrPageCount: host.ocr?.ocrPageCount ?? 0,
        unitBasis, units, ...map, text: { location, ...(location === 'inline' ? { inline: text } : {}),
            sha256: await ports.sha256(new TextEncoder().encode(text)), chars: text.length } };
}

function withPrescriptionTaxCodes(prescription: DossierPrescriptionRead | undefined,
    existing: DossierTaxCodeEvidence[], extraction: DossierExtraction): DossierTaxCodeEvidence[] {
    if (prescription?.status !== 'recognized' || extraction.stepMap?.kind !== 'paged'
        || prescription.issues.some(({ code }) => code === 'role_conflict' || code === 'ocr_unverified')) return existing;
    const subjects = new Set(prescription.headers.flatMap(({ fields }) => fields.subject ? [fields.subject.value] : []));
    const prescriberSteps = new Map<string, Set<string>>();
    for (const { prescriber } of prescription.headers) {
        if (!prescriber || subjects.has(prescriber.value)) continue;
        const ids = prescriberSteps.get(prescriber.value) ?? new Set<string>();
        for (const { stepId } of prescriber.citations) ids.add(stepId);
        prescriberSteps.set(prescriber.value, ids);
    }
    const steps = extraction.stepMap.pages.flatMap(({ steps }) => steps);
    const professionals = [...prescriberSteps].filter(([value, ids]) =>
        steps.filter(({ text }) => text.toUpperCase().includes(value)).every(({ id }) => ids.has(id))).map(([value]) => value);
    return [
        ...existing.filter(({ value }) => !subjects.has(value) && !professionals.includes(value)),
        ...[...subjects].map((value): DossierTaxCodeEvidence => ({ value, role: 'patient_cf', checksumValid: true })),
        ...professionals.map((value): DossierTaxCodeEvidence => ({ value, role: 'professional_cf', checksumValid: true,
            explicitProfessional: true, professionalLabelScope: 'prescriber_block' })),
    ];
}

function prescriptionFromExtraction(extraction: DossierExtraction): DossierPrescriptionRead {
    return readDossierPrescription(extraction.stepMap, extraction.prescriptionProfiles);
}

export function readDossierRecordPrescription(record: DossierRecord): DossierPrescriptionRead | undefined {
    if (record.source.kind !== 'pdf' || record.cda) return undefined;
    return readDossierPrescription(readDossierStepMap(record.extraction.stepMap, record.source.sha256), record.extraction.prescriptionProfiles);
}

export function evaluateDraftGroupIdentity(group: DossierDraftGroup, patients: readonly DossierPatient[], linkedPatientId: string | null): DossierIdentityEvaluation {
    const ready = group.sources.filter(source => source.status === 'ready');
    const cdaBlock = cdaIdentityBlock(ready, patients, linkedPatientId, group.physicianTaxCode);
    if (cdaBlock) return cdaBlock;
    const identity = evaluateDossierGroupIdentity(ready, patients, linkedPatientId, group.physicianTaxCode);
    const declared = group.declaredTaxCode;
    if (!declared) return identity;
    const linked = linkedPatientId ? patients.find((patient) => patient.id === linkedPatientId) : undefined;
    const holders = patients.filter((patient) => patient.taxCode.trim().toUpperCase() === declared).map((patient) => patient.id);
    if (linked && linked.taxCode.trim().toUpperCase() !== declared) {
        return { status: 'discordant', blocking: true, confirmationRequired: true, documentPatientCodes: identity.documentPatientCodes, candidatePatientIds: holders,
            message: 'La cartella è di un altro codice fiscale. Nessuna fonte verrà salvata su questa scheda.' };
    }
    const documentCode = identity.documentPatientCodes.length === 1 && !identity.blocking ? identity.documentPatientCodes[0] : null;
    if (documentCode && documentCode !== declared) {
        return { status: 'discordant', blocking: true, confirmationRequired: true, documentPatientCodes: identity.documentPatientCodes, candidatePatientIds: [],
            message: 'Il codice fiscale nei documenti non è quello della cartella. Nessuna fonte verrà salvata.' };
    }
    return identity;
}

export function dossierGroupDestination(group: DossierDraftGroup, patients: readonly DossierPatient[], chosenPatientId: string | undefined): string {
    if (chosenPatientId !== undefined) return chosenPatientId;
    const identity = evaluateDraftGroupIdentity(group, patients, null);
    return identity.status === 'suggested' ? identity.candidatePatientIds[0] : '';
}

// Confini di scrittura: la revoca resta revoca, mai un errore di rete

type Guard = () => void;

function guardOf(signal: AbortSignal, isCurrent: () => boolean): Guard { return () => assertLive(signal, isCurrent); }

/**
 * Ogni chiamata che può scrivere passa da qui: controllo prima dell'invio e dopo la
 * risposta. Se il contesto è stato ritirato durante l'attesa, l'errore originale non
 * viene trattato come esito incerto o fallimento: si propaga l'interruzione.
 */
async function boundary<T>(guard: Guard, operation: () => Promise<T>): Promise<T> {
    guard();
    try { return await operation(); } finally { guard(); }
}

// Acquisizione degli originali

export type DossierAcquireOutcome =
    | { key: string; status: 'stored' | 'reused'; attachmentId: string; verified: boolean; acquisition?: DossierAcquisitionReceipt; measured?: { original: number; artifact: number } }
    | { key: string; status: 'skipped'; reason: 'duplicate_in_selection' | 'already_imported' | 'excluded' | 'blocked' | 'unreadable' | 'unsupported_format' | 'identity_unconfirmed' | 'identity_unverified'; admission?: DossierDraftSource['admission'] }
    | { key: string; status: 'failed'; reason: 'source_changed' | 'too_large' | 'readback_mismatch' | 'write_failed' | 'artifact_conflict' | 'wait_changed'; attachmentId?: string };

async function matchesOriginal(ports: DossierPorts, id: string, patientId: string, bytes: Uint8Array, signal: AbortSignal, guard: Guard) {
    const stored = await ports.readAttachmentBytes(id, patientId, signal);
    try {
        guard();
        return stored?.byteLength === bytes.byteLength && stored.every((byte, index) => byte === bytes[index]);
    } finally { stored?.fill(0); }
}

/** Impronte degli originali con conservazione verificata sulla fonte host attuale: solo questi si possono saltare. */
export async function dossierImportedShas(ports: DossierPorts, patientId: string, signal: AbortSignal): Promise<ReadonlySet<string>> {
    return new Set(recordsBySha(await ports.listAttachments(patientId, signal), true).keys());
}

export function markImportedSources(group: DossierDraftGroup, imported: ReadonlySet<string> | undefined): DossierDraftGroup {
    return { ...group, sources: group.sources.map((source) => source.status === 'ready' && imported?.has(source.sha256) ? { ...source, status: 'already_imported' } : source) };
}

function recordsBySha(attachments: readonly DossierAttachmentMeta[], preservedOnly = false): Map<string, DossierAttachmentMeta> {
    const map = new Map<string, DossierAttachmentMeta>();
    for (const attachment of attachments) {
        const read = readDossierRecord(attachment.parseEvidenceArtifactSnapshot);
        if (read.status === 'present' && (!preservedOnly || preservationIsCurrent(read.record, attachment.currentness?.sourceRef))) map.set(read.record.source.sha256, attachment);
    }
    return map;
}

/**
 * Acquisisce le fonti di un gruppo sul paziente confermato. Richiede che la
 * valutazione d'identità, ricalcolata qui sui dati correnti, non sia bloccante.
 */
export async function acquireDossierGroup(
    ports: DossierPorts,
    input: { group: DossierDraftGroup; patientId: string; confirmed: boolean; closes?: DossierCloses; signal: AbortSignal; isCurrent: () => boolean;
        onProgress?: (outcome: DossierAcquireOutcome) => void },
): Promise<DossierAcquireOutcome[]> {
    const { group, patientId, signal, isCurrent } = input;
    const guard = guardOf(signal, isCurrent);
    if (!input.confirmed) throw new Error('Collegamento non confermato dal medico.');
    const patients = await boundary(guard, () => ports.listPatients(signal));
    const physicianTaxCode = await boundary(guard, () => ports.physicianTaxCode?.(signal) ?? Promise.resolve(null));
    const identity = evaluateDraftGroupIdentity({ ...group, physicianTaxCode }, patients, patientId);
    if (identity.blocking || !patients.some((patient) => patient.id === patientId)) throw new DossierIdentityBlocked(identity);
    const uncertainKeys = new Set((identity.uncertainDocuments ?? []).map((doc) => doc.key).filter((key): key is string => Boolean(key)));
    const confirmedAt = ports.now().toISOString();
    const outcomes: DossierAcquireOutcome[] = [];
    for (const source of group.sources) {
        guard();
        const outcome: DossierAcquireOutcome = source.status !== 'ready'
            ? { key: source.key, status: 'skipped', reason: source.status, ...(source.admission ? { admission: source.admission } : {}) }
            : uncertainKeys.has(source.key)
                ? { key: source.key, status: 'skipped', reason: 'identity_unconfirmed' }
                : source.unverifiedIdentity === 'pending'
                ? { key: source.key, status: 'skipped', reason: 'identity_unverified' }
                : await acquireOne(ports, source, patientId, identity, confirmedAt, signal, guard, patients, physicianTaxCode, input.closes?.[source.sha256]);
        const superseded = group.sources.some(other => other !== source && cdaSupersedes(other.cda, source.cda));
        const acquired = outcome.status === 'stored' || outcome.status === 'reused'
            ? await acquireStoredDocument(ports, patientId, source, outcome, signal, guard, superseded)
            : outcome.status === 'skipped' && outcome.reason === 'already_imported' && ports.acquisition
                ? await resumeStoredDocument(ports, patientId, source, outcome, signal, guard, superseded)
                : outcome;
        outcomes.push(acquired);
        input.onProgress?.(acquired);
    }
    return outcomes;
}

export class DossierIdentityBlocked extends Error {
    constructor(readonly identity: DossierIdentityEvaluation) { super(identity.message); }
}

function initialRecord(source: DossierDraftSource, ports: DossierPorts, identity: DossierIdentityEvaluation, confirmedAt: string, reusedExisting: boolean,
    physicianOnly: boolean): DossierRecord {
    const separation = separatedFiles.get(source.file)?.receipt;
    return {
        schemaVersion: DOSSIER_SCHEMA_VERSION,
        ...(separation ? { separation } : {}),
        importId: ports.newId(),
        source: { sha256: source.sha256, byteLength: source.size, mediaType: source.classification.mediaType, kind: source.classification.kind,
            relativePath: source.relativePath, fileName: source.fileName },
        preservation: { state: 'pending_readback', reusedExisting },
        extraction: source.extraction,
        ...(source.cda ? { cda: source.cda } : {}),
        extractionAttempts: source.classification.extractable
            ? [{ at: confirmedAt, outcome: source.extraction.state === 'extracted' ? 'extracted' : 'failed',
                ...(source.extraction.state === 'failed' ? { detail: source.extraction.detail } : {}) }] : [],
        identity: {
            taxCodes: source.taxCodes,
            patientNames: source.patientNames,
            ...(source.confirmedUncertainCodes?.length ? { confirmedUncertainCodes: [...source.confirmedUncertainCodes] } : {}),
            status: identity.status,
            ...(physicianOnly ? { verification: 'physician' as const } : {}),
            confirmedAt,
        },
        documentDate: source.documentDate,
        classification: source.classificationResult,
        facts: source.facts.map(incomingFact),
        residualReview: { state: 'pending' },
        applied: [],
        pendingWrites: [],
        updatedAt: confirmedAt,
    };
}

async function acquireOne(
    ports: DossierPorts, source: DossierDraftSource, patientId: string, identity: DossierIdentityEvaluation, confirmedAt: string,
    signal: AbortSignal, guard: Guard, patients: readonly DossierPatient[], physicianCode: string | null, closes: DossierCloses[string] | undefined,
): Promise<DossierAcquireOutcome> {
    let bytes: Uint8Array;
    try { bytes = await source.file.read(); } catch { return { key: source.key, status: 'failed', reason: 'source_changed' }; }
    try {
        guard();
        // La fonte su disco deve essere quella inventariata e mostrata al medico.
        if (await ports.sha256(bytes) !== source.sha256) return { key: source.key, status: 'failed', reason: 'source_changed' };
        const host = await boundary(guard, () => extractWithRetry(ports, bytes, signal));
        const admission = evaluateDossierAdmission(host, source.sha256, source.fileName, physicianCode);
        if (admission.status === 'unverified' && source.unverifiedIdentity !== 'confirmed') return { key: source.key, status: 'skipped', reason: 'identity_unverified' };
        if (admission.status !== 'admitted' && admission.status !== 'unverified') return { key: source.key, status: 'skipped', reason: admission.status, admission };
        const physicianOnly = admission.status === 'unverified';
        const extracted = host.status === 'extracted' ? host.markdown : null;
        if (source.text !== null && source.text !== extracted) return { key: source.key, status: 'failed', reason: 'source_changed' };
        const cda = cdaForDossier(host.cda, source.sha256, source.fileName, extracted);
        const identityText = dossierIdentityText(host, source.sha256);
        const freshIdentity = { taxCodes: withCdaTaxCodes(cda, collectDossierTaxCodes(identityText)),
            patientNames: collectDossierPatientNames(identityText), confirmedUncertainCodes: source.confirmedUncertainCodes, cda };
        const separated = separatedFiles.get(source.file);
        if (cdaIdentityBlock([freshIdentity], patients, patientId, physicianCode)
            || evaluateDossierGroupIdentity([freshIdentity], patients, patientId, physicianCode).blocking
            || separated && (!extracted || uniqueSeparatedPatient(separated.patientCode, identityText, patients)?.id !== patientId)) {
            return { key: source.key, status: 'skipped', reason: 'identity_unconfirmed' };
        }

        for (let attempt = 0; attempt < 2; attempt += 1) {
            const seen = await boundary(guard, () => ports.listAttachments(patientId, signal));
            // Senza leggere tutti gli artefatti non si può escludere un duplicato.
            if (seen.some((item) => item.artifactUnreadable)) return { key: source.key, status: 'failed', reason: 'artifact_conflict' };
            const existing = recordsBySha(seen).get(source.sha256);
            if (existing) return await verifyReadback(ports, existing, bytes, source.key, 'reused', signal, guard,
                source, source.cda?.status === 'structured' ? source.cda : undefined, separated?.receipt);
            // Un allegato già in app senza record dossier: stessa dimensione, poi confronto dei byte.
            for (const candidate of seen.filter((item) => item.size === bytes.byteLength && readDossierRecord(item.parseEvidenceArtifactSnapshot).status === 'absent')) {
                if (!await matchesOriginal(ports, candidate.id, patientId, bytes, signal, guard)) continue;
                const record = initialRecord(source, ports, identity, confirmedAt, true, physicianOnly);
                let snapshot: string;
                try {
                    snapshot = writeDossierRecordIntoSnapshot(candidate.parseEvidenceArtifactSnapshot, withInlineText(record, source.text),
                        { attachmentId: candidate.id, fileName: source.fileName, text: source.text });
                } catch { return { key: source.key, status: 'failed', reason: 'artifact_conflict', attachmentId: candidate.id }; }
                if (await ports.measureArtifact(snapshot) > ports.limits.updateRequestBytes) return { key: source.key, status: 'failed', reason: 'too_large', attachmentId: candidate.id };
                try { await boundary(guard, () => ports.updateArtifact(candidate, snapshot)); }
                catch (error) {
                    if (error instanceof DossierAbortedError) throw error;
                    if (error instanceof DossierVersionConflict) break;
                    return { key: source.key, status: 'failed', reason: 'write_failed', attachmentId: candidate.id };
                }
                const reread = (await boundary(guard, () => ports.listAttachments(patientId, signal))).find(item => item.id === candidate.id);
                if (!reread) return { key: source.key, status: 'failed', reason: 'write_failed', attachmentId: candidate.id };
                return await verifyReadback(ports, reread, bytes, source.key, 'reused', signal, guard);
            }
            if (attempt > 0 && recordsBySha(seen).size === 0 && seen.some((item) => item.size === bytes.byteLength)) continue;
            const id = ports.newId();
            const record = initialRecord(source, ports, identity, confirmedAt, false, physicianOnly);
            const base = { id, patientId, name: source.fileName, type: source.classification.mediaType, size: bytes.byteLength, bytes };
            const probe = await ports.measureCreate({ ...base, parseEvidenceArtifactSnapshot: writeDossierRecordIntoSnapshot(undefined, record, { attachmentId: id, fileName: source.fileName, text: source.text }) });
            // La misura dell'originale cifrato resta nel record: lo spazio si attribuisce alla fonte e al paziente.
            const measuredRecord: DossierRecord = { ...record, storage: { originalCiphertextChars: probe.original, measuredAt: ports.now().toISOString() } };
            const create = { ...base, parseEvidenceArtifactSnapshot: writeDossierRecordIntoSnapshot(undefined, measuredRecord, { attachmentId: id, fileName: source.fileName, text: source.text }) };
            const measured = await ports.measureCreate(create);
            if (measured.request > ports.limits.createRequestBytes || measured.artifact > ports.limits.updateRequestBytes) {
                return { key: source.key, status: 'failed', reason: 'too_large' };
            }
            let created: DossierAttachmentMeta | undefined;
            try {
                await boundary(guard, () => ports.createAttachment(create, seen, closes));
            } catch (error) {
                if (error instanceof DossierAbortedError) throw error;
                if (error instanceof DossierCollectionChanged) continue;
                if (error instanceof ReportWaitChangedError) return { key: source.key, status: 'failed', reason: 'wait_changed' };
                // Esito incerto: si rilegge per sha256, mai per nome.
                created = recordsBySha(await boundary(guard, () => ports.listAttachments(patientId, signal))).get(source.sha256);
                if (!created) return { key: source.key, status: 'failed', reason: 'write_failed' };
            }
            created ??= (await boundary(guard, () => ports.listAttachments(patientId, signal))).find(item => item.id === id);
            if (!created) return { key: source.key, status: 'failed', reason: 'write_failed', attachmentId: id };
            const verified = await verifyReadback(ports, created, bytes, source.key, 'stored', signal, guard);
            return verified.status === 'stored' ? { ...verified, measured: { original: measured.original, artifact: measured.artifact } } : verified;
        }
        return { key: source.key, status: 'failed', reason: 'write_failed' };
    } finally { bytes.fill(0); }
}

function withInlineText(record: DossierRecord, text: string | null): DossierRecord {
    if (record.extraction.state !== 'extracted' || text === null) return record;
    return { ...record, extraction: { ...record.extraction, text: { ...record.extraction.text, location: 'inline', inline: text } } };
}

/**
 * Confronta SEMPRE i byte correnti dell'allegato con la fonte, anche se un'attestazione
 * precedente esiste, e la riscrive legata alla currentness host osservata.
 */
async function verifyReadback(
    ports: DossierPorts, attachment: DossierAttachmentMeta, bytes: Uint8Array, key: string, status: 'stored' | 'reused',
    signal: AbortSignal, guard: Guard, source?: DossierDraftSource,
    cda?: Extract<DossierCda, { status: 'structured' }>, separation?: DossierSeparationReceipt,
): Promise<DossierAcquireOutcome> {
    const read = readDossierRecord(attachment.parseEvidenceArtifactSnapshot);
    if (read.status !== 'present') return { key, status: 'failed', reason: 'artifact_conflict', attachmentId: attachment.id };
    const same = await matchesOriginal(ports, attachment.id, attachment.patientId, bytes, signal, guard);
    const now = ports.now().toISOString();
    // Un dossier già acquisito riceve le nuove proposte preparate da decidere; quelle note restano come sono.
    const { extraction, facts } = read.record;
    let added: DossierFact[] = [];
    if (same && extraction.state === 'extracted' && source?.extraction.state === 'extracted' && extraction.text.sha256 === source.extraction.text.sha256) {
        const known = new Set(facts.map(fact => fact.factId));
        for (const fact of facts) if (fact.origin === 'prepared' && fact.kind === 'therapy' && fact.evidence)
            known.add(stableFactId(source.sha256, fact, fact.evidence, source.text, extraction.units));
        added = source.facts.filter(fact => (fact.origin === 'prepared' || fact.cdaEvidence !== undefined) && !known.has(fact.factId)).map(incomingFact);
    }
    if (added.length) {
        // Un'aggiunta che porterebbe l'artefatto oltre il limite non si fa: il dossier resta com'era.
        const probe = writeDossierRecordIntoSnapshot(attachment.parseEvidenceArtifactSnapshot, { ...read.record, facts: [...read.record.facts, ...added] },
            { attachmentId: attachment.id, fileName: read.record.source.fileName, text: null });
        if (await ports.measureArtifact(probe) > ports.limits.updateRequestBytes) added = [];
    }
    const record: DossierRecord = { ...read.record, updatedAt: now, ...(same && cda ? { cda } : {}),
        ...(same && separation && !read.record.separation ? { separation } : {}),
        ...(added.length ? { facts: [...read.record.facts, ...added] } : {}), preservation: same
        ? { reusedExisting: read.record.preservation.reusedExisting, state: 'verified', verifiedAt: now, ...(attachment.currentness ? { verifiedSourceRef: attachment.currentness.sourceRef } : {}) }
        : { reusedExisting: read.record.preservation.reusedExisting, state: 'mismatch' } };
    try {
        const snapshot = writeDossierRecordIntoSnapshot(attachment.parseEvidenceArtifactSnapshot, record,
            { attachmentId: attachment.id, fileName: record.source.fileName, text: null });
        if (same && (cda || separation) && await ports.measureArtifact(snapshot) > ports.limits.updateRequestBytes) {
            return { key, status: 'failed', reason: 'too_large', attachmentId: attachment.id };
        }
        await boundary(guard, () => ports.updateArtifact(attachment, snapshot));
    } catch (error) {
        if (error instanceof DossierAbortedError) throw error;
        return { key, status: 'failed', reason: same ? 'write_failed' : 'readback_mismatch', attachmentId: attachment.id };
    }
    return same ? { key, status, attachmentId: attachment.id, verified: true } : { key, status: 'failed', reason: 'readback_mismatch', attachmentId: attachment.id };
}

// Dossier del paziente: lettura dal sistema, non dalla memoria della pagina

export interface DossierDocumentView {
    attachment: DossierAttachmentMeta;
    record: DossierRecord;
    text: string | null;
    textVerified: boolean;
    preservationCurrent: boolean;
    coverage: DossierCoverage;
    residual: DossierResidualSegment[];
    /** Byte cifrati dell'artefatto misurati alla lettura; null se non misurabile. */
    artifactCiphertextChars: number | null;
}

export interface DossierPatientView {
    patient: DossierPatient;
    documents: DossierDocumentView[];
    invalidDocuments: number;
    assessments: Map<string, DossierFactAssessment>;
    current: DossierCurrentRecords;
    exemptionCodes: ReadonlySet<string>;
}

const incomingFact = (fact: DossierFact): DossierFact => fact.kind === 'therapy'
    ? clearDraftStart(decideByPhysician(fact, 'pending')) : fact;

export function invalidateTherapyEdit(before: DossierFact, after: DossierFact): DossierFact {
    return before.kind === 'therapy' && ['drugName', 'activePrinciple', 'dosage'].some(key => before.values[key] !== after.values[key])
        ? incomingFact(after) : after;
}

function clearDraftStart(fact: DossierFact): DossierFact {
    const values: DossierFact['values'] = { ...fact.values, startDate: '' };
    delete values.startDateSource;
    delete values.confirmedStartDate;
    delete values.confirmedWithoutStartOn;
    const cleared = { ...fact, values };
    delete cleared.recordId;
    return cleared;
}

const reviewed = (record: DossierRecord, fact: DossierFact) => record.reviewedTherapies?.[fact.factId] === dossierFactFingerprint(fact);

function recheckUnwrittenPreparedFacts(record: DossierRecord, text: string | null, exemptionCodes: ReadonlySet<string>): DossierRecord {
    const units = record.extraction.state === 'extracted' ? record.extraction.units : [];
    const check = dossierFieldRecheck(exemptionCodes);
    const facts = record.facts.map(fact => {
        const automatic = fact.decision === 'accepted' && fact.decidedBy === 'accept_verified';
        const unconfirmed = fact.kind === 'therapy' && (fact.decision !== 'accepted' || !reviewed(record, fact));
        if (fact.decision !== 'pending' && !automatic && !unconfirmed) return fact;
        if (record.pendingWrites?.some(claim => claim.factId === fact.factId)) return fact;
        const lastWrite = latestAppliedOutcome(record, fact.factId);
        if (lastWrite && lastWrite.outcome !== 'failed') return fact;
        if (unconfirmed) fact = clearDraftStart(fact);
        const checked = check(fact, text, units, record.documentDate?.value, record.source.fileName);
        return checked !== fact && automatic ? decideByPhysician(checked, 'pending') : checked;
    });
    return { ...record, facts };
}

export async function loadPatientDossier(ports: DossierPorts, patientId: string, signal: AbortSignal): Promise<DossierPatientView | null> {
    const physicianTaxCode = await ports.physicianTaxCode?.(signal);
    const patient = await ports.getPatient(patientId, signal);
    if (!patient || signal.aborted) return null;
    const [attachments, current, exemptionCodes] = await Promise.all([
        ports.listAttachments(patientId, signal), ports.currentRecords(patientId, signal), ports.exemptionCodes(signal),
    ]);
    const documents: DossierDocumentView[] = [];
    let invalidDocuments = 0;
    for (const attachment of attachments) {
        if (attachment.patientId !== patientId) continue;
        const read = readDossierRecord(attachment.parseEvidenceArtifactSnapshot);
        if (read.status === 'invalid') { invalidDocuments += 1; continue; }
        if (read.status !== 'present') continue;
        const text = resolveDossierText(attachment.parseEvidenceArtifactSnapshot!, read.record);
        const textVerified = read.record.extraction.state === 'extracted' && text !== null
            && await ports.sha256(new TextEncoder().encode(text)) === read.record.extraction.text.sha256;
        let artifactCiphertextChars: number | null = null;
        try { artifactCiphertextChars = await ports.measureArtifact(attachment.parseEvidenceArtifactSnapshot!); } catch { artifactCiphertextChars = null; }
        const identity = evaluateDossierRecordIdentity(read.record, patient, physicianTaxCode);
        const record = recheckUnwrittenPreparedFacts(read.record, textVerified ? text : null, exemptionCodes);
        const coverageRecord = { ...record, identity: { ...record.identity, status: identity.status } };
        documents.push({ attachment, record, text, textVerified,
            preservationCurrent: preservationIsCurrent(read.record, attachment.currentness?.sourceRef),
            coverage: evaluateDossierCoverage(coverageRecord, textVerified, attachment.currentness?.sourceRef ?? ''),
            residual: textVerified && text !== null && read.record.extraction.state === 'extracted' ? dossierResidualSegments(text, read.record.extraction.units, read.record.facts) : [],
            artifactCiphertextChars });
    }
    documents.sort((a, b) => (a.record.documentDate?.value ?? '9999').localeCompare(b.record.documentDate?.value ?? '9999') || a.attachment.id.localeCompare(b.attachment.id));
    const assessments = reconcileDossierFacts(documents.map((document) => ({ documentKey: document.attachment.id,
        documentDate: document.record.documentDate?.value ?? null, facts: document.record.facts })), current);
    return { patient, documents, invalidDocuments, assessments, current, exemptionCodes };
}

// Revisione: CAS sulla revisione mostrata al medico

export class DossierReviewNotice extends Error {}
export class DossierStaleError extends DossierReviewNotice { constructor() { super('Il documento è cambiato: rileggi il dossier prima di continuare.'); } }
export class DossierArtifactTooLarge extends DossierReviewNotice { constructor() { super('Artefatto oltre il limite di aggiornamento.'); } }
export class DossierWriteInFlight extends DossierReviewNotice { constructor() { super('Una scrittura di questo fatto è in corso o ha esito da verificare: riprendi l’applicazione prima di modificarlo.'); } }

function sameCurrentness(left?: DossierCurrentness, right?: DossierCurrentness): boolean {
    return Boolean(left && right && left.sourceRef === right.sourceRef && left.revision === right.revision && left.freshnessEpoch === right.freshnessEpoch);
}

async function rereadDocument(ports: DossierPorts, patientId: string, attachmentId: string, signal: AbortSignal) {
    const attachment = (await ports.listAttachments(patientId, signal)).find((item) => item.id === attachmentId && item.patientId === patientId);
    if (!attachment) return null;
    const read = readDossierRecord(attachment.parseEvidenceArtifactSnapshot);
    return read.status === 'present' ? { attachment, record: read.record } : null;
}

export class DossierAdmissionBlocked extends DossierReviewNotice {
    constructor(readonly admission: Exclude<DossierAdmission, { status: 'admitted' }>) {
        super(DOSSIER_ADMISSION_LABEL[admission.code]);
    }
}

function admissionBlock(admission: DossierAdmission, record: DossierRecord, verifiedOnly = false) {
    if (admission.status === 'admitted' || !verifiedOnly && admission.status === 'unverified' && record.identity.verification === 'physician') return null;
    return admission;
}

async function storedDossierAdmission(ports: DossierPorts, document: NonNullable<Awaited<ReturnType<typeof rereadDocument>>>,
    signal: AbortSignal, guard: Guard, validateDestination = false): Promise<DossierAdmission> {
    const { attachment, record } = document;
    const bytes = await boundary(guard, () => ports.readAttachmentBytes(attachment.id, attachment.patientId, signal));
    if (!bytes) return { status: 'blocked', code: 'source_changed' };
    try {
        if (await ports.sha256(bytes) !== record.source.sha256) return { status: 'blocked', code: 'source_changed' };
        const host = await boundary(guard, () => extractWithRetry(ports, bytes, signal));
        const physicianCode = await boundary(guard, () => ports.physicianTaxCode?.(signal) ?? Promise.resolve(null));
        const admission = evaluateDossierAdmission(host, record.source.sha256, record.source.fileName, physicianCode);
        if (admissionBlock(admission, record) || (!validateDestination && !record.separation)) return admission;
        if (host.status !== 'extracted') return record.extraction.state === 'extracted' || record.separation
            ? { status: 'blocked', code: 'admission_unavailable' } : admission;
        const patients = await boundary(guard, () => ports.listPatients(signal));
        const cda = cdaForDossier(host.cda, record.source.sha256, record.source.fileName, host.markdown);
        const identityText = dossierIdentityText(host, record.source.sha256);
        const identity = { cda, taxCodes: withCdaTaxCodes(cda, collectDossierTaxCodes(identityText)),
            patientNames: collectDossierPatientNames(identityText), confirmedUncertainCodes: record.identity.confirmedUncertainCodes };
        const patient = patients.find(({ id }) => id === attachment.patientId);
        if (!patient || cdaIdentityBlock([identity], patients, patient.id, physicianCode)
            || evaluateDossierGroupIdentity([identity], patients, patient.id, physicianCode).blocking
            || record.separation && uniqueSeparatedPatient(patient.taxCode.trim().toUpperCase(), identityText, patients)?.id !== patient.id) {
            return { status: 'blocked', code: 'identity_conflict' };
        }
        return admission;
    } finally { bytes.fill(0); }
}

async function persistRecord(ports: DossierPorts, attachment: DossierAttachmentMeta, record: DossierRecord, guard: Guard): Promise<void> {
    const snapshot = writeDossierRecordIntoSnapshot(attachment.parseEvidenceArtifactSnapshot, record,
        { attachmentId: attachment.id, fileName: record.source.fileName, text: null });
    if (await ports.measureArtifact(snapshot) > ports.limits.updateRequestBytes) throw new DossierArtifactTooLarge();
    await boundary(guard, () => ports.updateArtifact(attachment, snapshot));
}

function evaluateDossierRecordIdentity(record: DossierRecord, patient: DossierPatient, physicianTaxCode?: string | null): DossierIdentityEvaluation {
    return cdaIdentityBlock([{ ...record.identity, cda: record.cda }], [patient], patient.id, physicianTaxCode)
        ?? evaluateDossierGroupIdentity([record.identity], [patient], patient.id, physicianTaxCode);
}

export function canReopenDossierFact(record: DossierRecord, fact: DossierFact) {
    const last = latestAppliedOutcome(record, fact.factId);
    return fact.decidedBy === 'accept_verified' && last?.outcome === 'uncertain' && !!last.reviewClaimAt
        && last.factFingerprint === dossierFactFingerprint(fact)
        && hasWriteClaim(record, { factId: fact.factId, recordId: last.recordId, factFingerprint: last.factFingerprint, at: last.reviewClaimAt });
}

/** Salva decisioni o correzioni del medico sulla revisione che stava guardando. */
export async function saveDossierReview(
    ports: DossierPorts,
    input: { patientId: string; attachmentId: string; expected: DossierCurrentness; signal: AbortSignal; isCurrent: () => boolean;
        change: (record: DossierRecord) => DossierRecord },
): Promise<void> {
    const guard = guardOf(input.signal, input.isCurrent);
    const current = await boundary(guard, () => rereadDocument(ports, input.patientId, input.attachmentId, input.signal));
    if (!current || !sameCurrentness(current.attachment.currentness, input.expected)) throw new DossierStaleError();
    const reviewedTherapies = { ...current.record.reviewedTherapies };
    const draft = structuredClone(current.record);
    draft.facts = draft.facts.map(fact => fact.kind === 'therapy' && !reviewed(draft, fact) && !latestAppliedOutcome(draft, fact.factId)
        && !draft.pendingWrites?.some(claim => claim.factId === fact.factId) ? clearDraftStart(fact) : fact);
    const changed = input.change(draft);
    const original = new Map(current.record.facts.map(fact => [fact.factId, fact]));
    const next = { ...changed, reviewedTherapies, facts: structuredClone(changed.facts).map(fact => {
        const before = original.get(fact.factId);
        if (before && reviewed(current.record, before)) fact = invalidateTherapyEdit(before, fact);
        return fact.kind === 'therapy' && fact.decision !== 'accepted' ? clearDraftStart(fact) : fact;
    }) };
    const admission = await storedDossierAdmission(ports, current, input.signal, guard);
    const blocked = admissionBlock(admission, current.record);
    if (blocked) throw new DossierAdmissionBlocked(blocked);
    // Registro, autorizzazioni e provenienza appartengono all'applicazione, mai alla revisione.
    const protectedFields = ({ applied, pendingWrites = [], importId, source, cda, separation, identity, preservation, documentDate }: DossierRecord) =>
        JSON.stringify([applied, pendingWrites, importId, source.sha256, cda, separation, identity, preservation, documentDate]);
    if (protectedFields(next) !== protectedFields(current.record)) throw new DossierReviewNotice('La revisione non può modificare provenienza o registro.');
    for (const fact of next.facts) {
        const before = original.get(fact.factId);
        if (JSON.stringify(before?.cdaEvidence) !== JSON.stringify(fact.cdaEvidence)
            || before?.cdaEvidence && (before.origin !== fact.origin || JSON.stringify(before.evidence) !== JSON.stringify(fact.evidence))) {
            throw new DossierReviewNotice('La revisione non può cambiare il riferimento alla fonte CDA2.');
        }
        if (before && JSON.stringify(before) === JSON.stringify(fact)) continue;
        delete reviewedTherapies[fact.factId];
        if (fact.kind === 'therapy' && fact.decision === 'accepted' && !fact.decidedBy) {
            const unknown = !fact.values.startDate && fact.values.status === 'active' && !fact.values.endDate
                && validIsoDate(fact.values.confirmedWithoutStartOn) && fact.values.confirmedWithoutStartOn === current.record.documentDate?.value;
            if (!unknown && (fact.values.startDateSource !== 'manual' || !validIsoDate(fact.values.startDate) || Date.parse(fact.values.startDate) > new Date().setHours(23, 59, 59, 999))) throw new DossierReviewNotice('Inserisci a mano una data di inizio valida, entro oggi.');
            fact.recordId = await boundary(guard, () => ports.confirmTherapy(recordFor(fact, input.patientId, input.attachmentId, ports.now(), null)!.record, input.signal))
                .catch(() => { guard(); throw new DossierReviewNotice('Terapia non confermata: revisione non salvata.'); });
            reviewedTherapies[fact.factId] = dossierFactFingerprint(fact);
        }
        if (!before) continue;
        if (current.record.pendingWrites?.some(claim => claim.factId === fact.factId)) {
            if (!canReopenDossierFact(current.record, before) || JSON.stringify(fact) !== JSON.stringify(decideByPhysician(before, 'pending'))) throw new DossierWriteInFlight();
            next.pendingWrites = next.pendingWrites?.filter(claim => claim.factId !== fact.factId);
        }
        const applied = latestAppliedOutcome(current.record, fact.factId);
        if (isWrittenOutcome(applied?.outcome)) throw new DossierReviewNotice('Un fatto già scritto non si modifica dal dossier: correggilo nella scheda.');
    }
    for (const before of current.record.facts) {
        if (!next.facts.some((fact) => fact.factId === before.factId)) throw new DossierReviewNotice('Un fatto non si elimina dal dossier: rifiutalo.');
    }
    try { await persistRecord(ports, current.attachment, { ...next, updatedAt: ports.now().toISOString() }, guard); }
    catch (error) { if (error instanceof DossierVersionConflict) throw new DossierStaleError(); throw error; }
}

// Riprova dell'estrazione locale dall'originale conservato

export type DossierRetryOutcome = 'extracted' | 'failed' | 'stale' | 'not_retryable' | 'source_changed';

/**
 * Rilegge l'originale conservato (byte decifrati, sha256 uguale alla fonte) e ripete
 * l'estrazione locale. Il nuovo testo entra inline; i fatti già presenti, decisi o no,
 * restano intatti; le nuove proposte si aggiungono da decidere; il residuo torna da rivedere.
 */
export async function retryDossierExtraction(
    ports: DossierPorts,
    input: { patientId: string; attachmentId: string; expected: DossierCurrentness; signal: AbortSignal; isCurrent: () => boolean },
): Promise<DossierRetryOutcome> {
    const guard = guardOf(input.signal, input.isCurrent);
    const current = await boundary(guard, () => rereadDocument(ports, input.patientId, input.attachmentId, input.signal));
    if (!current || !sameCurrentness(current.attachment.currentness, input.expected)) return 'stale';
    const record = current.record;
    if (record.extraction.state === 'extracted' || (record.extraction.state === 'not_extracted' && !['pdf', 'image', 'office', 'text'].includes(record.source.kind))) return 'not_retryable';
    const bytes = await boundary(guard, () => ports.readAttachmentBytes(current.attachment.id, input.patientId, input.signal));
    if (!bytes) return 'source_changed';
    let host: DossierHostExtraction;
    try {
        if (await ports.sha256(bytes) !== record.source.sha256) return 'source_changed';
        host = await boundary(guard, () => extractWithRetry(ports, bytes, input.signal));
    } finally { bytes.fill(0); }
    const at = ports.now().toISOString();
    const extraction = await boundary(guard, () => toDossierExtraction(ports, host, record.source.sha256, 'inline'));
    const text = host.status === 'extracted' ? host.markdown : '';
    const cda = cdaForDossier(host.cda, record.source.sha256, record.source.fileName, text) ?? record.cda;
    const prescription = record.source.kind === 'pdf' && !cda ? prescriptionFromExtraction(extraction) : undefined;
    const identityText = dossierIdentityText(host, record.source.sha256);
    const taxCodes = withPrescriptionTaxCodes(prescription, withCdaTaxCodes(cda, collectDossierTaxCodes(identityText)), extraction);
    const patientNames = collectDossierPatientNames(identityText);
    const patient = await boundary(guard, () => ports.getPatient(input.patientId, input.signal));
    const physicianTaxCode = await boundary(guard, () => ports.physicianTaxCode?.(input.signal) ?? Promise.resolve(null));
    if (!patient) return 'stale';
    const admission = evaluateDossierAdmission(host, record.source.sha256, record.source.fileName, physicianTaxCode);
    if (admission.status === 'unverified' && extraction.state === 'failed') return 'failed';
    const blocked = admissionBlock(admission, record);
    if (blocked) throw new DossierAdmissionBlocked(blocked);
    const identity = evaluateDossierGroupIdentity([{ taxCodes, patientNames }], [patient], input.patientId, physicianTaxCode);
    if (identity.blocking) throw new DossierAdmissionBlocked({ status: 'blocked', code: 'identity_conflict' });
    const cdaBlock = cdaIdentityBlock([{ cda, taxCodes, patientNames }], [patient], patient.id, physicianTaxCode);
    const cdaEvidence = cdaBlock && cda?.status === 'structured' ? { status: 'abstained', reason: 'discordant_identity' } as const : cda;
    const provenance = cdaEvidence ? { cda: cdaEvidence } : {};
    let next: DossierRecord;
    if (extraction.state === 'failed' || cdaBlock) {
        next = { ...record, ...provenance, updatedAt: at,
            ...(extraction.stepMap ? { extraction: { ...record.extraction, stepMap: extraction.stepMap,
                prescriptionProfiles: extraction.prescriptionProfiles } } : {}),
            extractionAttempts: [...(record.extractionAttempts ?? []), { at, outcome: 'failed',
                detail: extraction.state === 'failed' ? extraction.detail : 'unavailable' }] };
    } else {
        const exemptionCodes = await boundary(guard, () => ports.exemptionCodes(input.signal));
        const date = record.documentDate ?? (() => { const found = findExplicitDocumentDate(text, record.source.fileName); return found ? { value: found.date, source: found.source } : null; })();
        const proposed = extractDossierCandidates({ fileName: record.source.fileName, text, units: extraction.units, documentDate: date?.value ?? null, exemptionCodes,
            classification: record.classification === 'unknown' ? undefined : record.classification });
        const facts = cda ? cdaDossierFacts(cda, extraction.stepMap, text, extraction.units, proposed.facts)
            : prescription?.status === 'recognized' ? []
            : prescription?.status === 'excluded' ? proposed.facts.filter((fact) => fact.kind !== 'service_prescription') : proposed.facts;
        const known = new Set(record.facts.map((fact) => fact.factId));
        next = { ...record, ...provenance, updatedAt: at, extraction, documentDate: date,
            identity: { ...record.identity, taxCodes, patientNames, confirmedUncertainCodes: undefined, status: identity.status,
                verification: admission.status === 'unverified' ? 'physician' : undefined },
            classification: proposed.classification,
            facts: [...record.facts, ...facts.filter((fact) => !known.has(fact.factId))],
            residualReview: { state: 'pending' },
            extractionAttempts: [...(record.extractionAttempts ?? []), { at, outcome: 'extracted' }] };
    }
    try { await persistRecord(ports, current.attachment, next, guard); }
    catch (error) { if (error instanceof DossierVersionConflict) return 'stale'; throw error; }
    return cdaBlock ? 'failed' : extraction.state;
}

// Applicazione attraverso i writer ordinari

export interface DossierApplyResult {
    attachmentId: string;
    outcomes: DossierAppliedEntry[];
    stopped: null | 'stale' | 'identity' | 'registry' | 'refused' | 'aborted';
    partial: boolean;
    admission?: Exclude<DossierAdmission, { status: 'admitted' }>;
}

const dateIso = (value: string) => new Date(`${value}T00:00:00.000Z`).toISOString();

function documentRefs(attachmentId: string, fact: DossierFact): string {
    return JSON.stringify([{ attachmentId, factId: fact.factId, ...(fact.evidence ? { unit: fact.evidence.unit } : {}) }]);
}

function entryType(kind: DossierFact['kind']): 'exam' | 'note' | 'visit' {
    return ['imaging_report', 'document_entry'].includes(kind) ? 'exam' : kind === 'assessment' ? 'visit' : 'note';
}

function entryDossierMetadata(metadata: unknown): { factRef?: unknown; cdaEvidence?: unknown } | undefined {
    let value = metadata;
    if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return undefined; } }
    const dossier = isRecord(value) ? value.dossier : undefined;
    return isRecord(dossier) ? dossier : undefined;
}

export function entryFactRef(metadata: unknown): string | undefined {
    const ref = entryDossierMetadata(metadata)?.factRef;
    return typeof ref === 'string' ? ref : undefined;
}

function sameEntryProvenance(expected: unknown, stored: unknown): boolean {
    const left = entryDossierMetadata(expected);
    const right = entryDossierMetadata(stored);
    if (typeof left?.factRef !== 'string' || left.factRef !== right?.factRef) return false;
    if (left.cdaEvidence === undefined) return true;
    const sent = cdaFactEvidenceSchema.safeParse(left.cdaEvidence);
    const read = cdaFactEvidenceSchema.safeParse(right.cdaEvidence);
    return sent.success && read.success && JSON.stringify(sent.data) === JSON.stringify(read.data);
}

const listValue = (value: unknown) => JSON.stringify(Array.isArray(value) ? value : []);
const fieldMatches = {
    text: sameClinicalText, day: sameDay, dosage: sameDosage,
    factRef: sameEntryProvenance, exact: sameOptional, list: (a: unknown, b: unknown) => listValue(a) === listValue(b),
};

/**
 * Confronta il record riletto con il payload inviato su TUTTI i campi clinici. Un campo
 * opzionale non inviato deve tornare vuoto; un record cancellato non è un esito valido.
 */
function payloadMatcher(rules: Record<string, keyof typeof fieldMatches>, expected: Record<string, unknown>): (stored: Record<string, unknown>) => boolean {
    return stored => !stored.deletedAt && Object.entries(rules).every(([field, rule]) =>
        fieldMatches[rule](expected[field] as string, stored[field] as string));
}

interface RecordSpec { table: DossierRecordTable; record: Record<string, unknown>; matches: (stored: Record<string, unknown>) => boolean }

function recordFor(fact: DossierFact, patientId: string, attachmentId: string, now: Date, documentText: string | null): RecordSpec | null {
    const v = fact.values; const id = fact.recordId!;
    const base = { id, patientId };
    switch (fact.kind) {
        case 'therapy': {
            const record = { ...base, drugName: v.drugName.trim(), activePrinciple: v.activePrinciple?.trim() || null, dosage: v.dosage.trim(), status: v.status, startDate: v.startDate ? dateIso(v.startDate) : null,
                ...(!v.startDate ? { reportedOn: v.confirmedWithoutStartOn, reportSource: 'document' } : {}),
                endDate: v.endDate ? dateIso(v.endDate) : null, motivation: `Da documento ${fact.evidence ? `(unità ${fact.evidence.unit})` : ''}`.trim(), createdAt: now };
            return { table: 'therapies', record, matches: payloadMatcher({ patientId: 'exact', drugName: 'text', activePrinciple: 'text', dosage: 'dosage', status: 'exact', startDate: 'day', reportedOn: 'exact', reportSource: 'exact', endDate: 'day', motivation: 'text' }, record) };
        }
        case 'service_prescription': {
            const record = { ...base, prescribedAt: dateIso(v.prescribedAt), status: 'prescribed', category: v.category, ...(v.priority ? { priority: v.priority } : {}),
                serviceName: v.serviceName.trim(), clinicalQuestion: v.clinicalQuestion || null, requestReference: v.requestReference || null,
                source: 'document_review', documentRefs: documentRefs(attachmentId, fact), version: 1, createdAt: now };
            return { table: 'service_prescriptions', record, matches: payloadMatcher({ patientId: 'exact', prescribedAt: 'day', status: 'exact', category: 'exact', priority: 'exact',
                serviceName: 'text', clinicalQuestion: 'text', requestReference: 'exact', source: 'exact', documentRefs: 'exact' }, record) };
        }
        case 'prosthetic': {
            const record = { ...base, prescribedAt: dateIso(v.prescribedAt), status: v.status, category: v.category, description: v.description.trim(),
                isoCode: v.isoCode || null, source: 'document_review', documentRefs: documentRefs(attachmentId, fact), version: 1, createdAt: now };
            return { table: 'prosthetic_prescriptions', record, matches: payloadMatcher({ patientId: 'exact', prescribedAt: 'day', status: 'exact', category: 'exact',
                description: 'text', isoCode: 'exact', source: 'exact', documentRefs: 'exact' }, record) };
        }
        case 'observation': case 'diagnosis': case 'exemption': return null;
        default: {
            const title = fact.kind === 'reported_scale' ? `Scala riportata: ${v.scaleName} = ${v.scaleTotal}${v.scaleMax ? `/${v.scaleMax}` : ''}` : (v.title || '').trim() || fact.kind;
            const qualifiers = [v.subject && v.subject !== 'paziente' ? `Soggetto: ${v.subject}.` : '', v.temporality ? `Riferimento temporale: ${v.temporality}.` : '',
                v.certainty ? `Certezza: ${v.certainty}.` : ''].filter(Boolean).join(' ');
            const body = fact.kind === 'reported_scale'
                ? `Totale trascritto dal documento, non una somministrazione: ${v.scaleName} ${v.scaleTotal}${v.scaleMax ? `/${v.scaleMax}` : ''}.${v.text ? `\n\n${v.text}` : ''}`
                : v.textSource === 'document' ? documentText ?? ''
                    : v.textSource === 'prepared' ? [v.text, v.preparedNotes, 'Sintesi da estrazione preparata; il testo completo resta nell’allegato.'].filter(Boolean).join('\n\n') : v.text;
            const content = qualifiers ? `${qualifiers}\n\n${body}` : body;
            const record = { ...base, type: entryType(fact.kind), date: dateIso(v.date), title, content,
                attachments: [attachmentId], metadata: { dossier: { factRef: dossierFactRef(attachmentId, fact.factId), kind: fact.kind,
                    ...(fact.cdaEvidence ? { cdaEvidence: fact.cdaEvidence } : {}) } },
                createdAt: now, updatedAt: now };
            return { table: 'entries', record, matches: payloadMatcher({ patientId: 'exact', type: 'exact', date: 'day', title: 'text', content: 'exact', attachments: 'list', metadata: 'factRef' }, record) };
        }
    }
}

type WriteResult = { outcome: DossierAppliedEntry['outcome']; detail?: string };

function unconfirmedWrite(error: unknown): WriteResult {
    const status = error instanceof DossierWriteRejected ? error.status ?? 0 : 0;
    return status >= 400 && status < 500 && status !== 408 ? { outcome: 'failed', detail: `Scrittura rifiutata (${status}).` }
        : { outcome: 'uncertain', detail: 'Esito dell’invio non noto: riprendi la verifica prima di modificare il fatto.' };
}

/**
 * Lookup → riautorizzazione sull'esatta revisione → invio → rilettura su tutti i campi.
 * `authorize` rilegge il record dossier subito prima dell'invio; se il fatto o la sua
 * autorizzazione sono cambiati, non si scrive nulla.
 */
async function writeIdempotent(
    ports: DossierPorts, spec: RecordSpec, id: string, patientId: string, signal: AbortSignal, guard: Guard, authorize: () => Promise<boolean>,
): Promise<WriteResult | 'unauthorized'> {
    const before = await boundary(guard, () => ports.getRecord(spec.table, id, patientId, signal));
    const compare = (stored: Record<string, unknown>, detail = 'Il record riletto non corrisponde a quanto inviato.'): WriteResult =>
        spec.matches(stored) ? { outcome: 'applied' } : { outcome: 'conflict', detail };
    if (before) return compare(before, 'Un record con questo identificativo esiste con contenuto diverso.');
    if (!await authorize()) return 'unauthorized';
    try {
        await boundary(guard, () => ports.createRecord(spec.table, spec.record));
    } catch (error) {
        if (error instanceof DossierAbortedError) throw error;
        let after: Record<string, unknown> | undefined;
        try { after = await ports.getRecord(spec.table, id, patientId, signal); } catch { guard(); return { outcome: 'uncertain', detail: 'Esito non verificabile: rileggi prima di riprovare.' }; }
        guard();
        // Una rilettura vuota non esclude un commit ancora in volo dopo un timeout.
        return after ? compare(after) : unconfirmedWrite(error);
    }
    const after = await boundary(guard, () => ports.getRecord(spec.table, id, patientId, signal));
    if (!after) return { outcome: 'uncertain', detail: 'Scrittura confermata ma record non riletto.' };
    return compare(after);
}

function dossierAttestation(fact: DossierFact, attachmentId: string, fileName: string): DossierDiagnosis['attestation'] {
    const quote = fact.evidence?.excerpt.trim();
    if (!quote || !quote.toLowerCase().includes(diagnosisName(fact.values.description).toLowerCase()) || hasNegation(quote)) return;
    const { by, excluded } = visitSubject(quote, 0, quote.length);
    if (excluded) return;
    const evidence = { attachmentId, quote: quote.slice(0, 600) };
    if (doubtfulDiagnosis(quote, 0, quote.length)) return { status: 'to_verify', evidence };
    if (by || isDictation(fileName)) return { status: 'reported', by: by ?? 'clinician', evidence };
    return { status: 'documented', evidence };
}

async function applyPatientCode(
    ports: DossierPorts, attachmentId: string, fileName: string, patientId: string, fact: DossierFact, signal: AbortSignal, guard: Guard, authorize: () => Promise<boolean>,
): Promise<WriteResult | 'unauthorized'> {
    if (fact.kind === 'diagnosis' && !diagnosisName(fact.values.description)) return { outcome: 'failed', detail: 'Manca il nome della diagnosi.' };
    if (fact.kind === 'diagnosis' && fact.values.proposedCode && fact.values.code && fact.values.codeSelection !== 'document') {
        const code = fact.values.code;
        const title = await ports.icd11Title?.(code, signal).catch(() => null);
        guard();
        if (!title) return { outcome: 'failed', detail: 'Impossibile verificare il codice ICD-11 nel catalogo WHO. Controlla il codice e riprova.' };
    }
    const presence = (patient: DossierPatient) => currentPresence(fact, fact.factId, {
        diagnoses: patient.diagnoses ?? [], exemptions: patient.exemptions ?? [],
        therapies: [], observations: [], entries: [], servicePrescriptions: [], prostheticPrescriptions: [],
    });
    const patient = await boundary(guard, () => ports.getPatient(patientId, signal));
    if (!patient) return { outcome: 'failed', detail: 'Scheda non disponibile.' };
    const field = fact.kind === 'exemption' ? 'exemptions' : 'diagnoses';
    if (patient[field] === null) return { outcome: 'failed', detail: UNREADABLE_LIST[field] };
    const found = presence(patient);
    if (found) return { outcome: found.status, detail: found.detail };
    if (typeof patient.version !== 'number') return { outcome: 'failed', detail: 'Versione della scheda non disponibile.' };
    const version = patient.version;
    const attestation = fact.kind === 'diagnosis' && dossierAttestation(fact, attachmentId, fileName);
    const code: DossierPatientCode = fact.kind === 'exemption'
        ? { exemption: fact.values.code.toUpperCase() }
        : { diagnosis: { ...(attestation && { attestation }), code: fact.values.code ?? '', description: diagnosisName(fact.values.description),
            system: fact.values.system || (fact.values.code ? 'ICD-10' : ''), date: dateIso(fact.values.date) } };
    if (!await authorize()) return 'unauthorized';
    try {
        await boundary(guard, () => ports.appendPatientCode(patientId, version, code));
    } catch (error) {
        if (error instanceof DossierAbortedError) throw error;
        if (error instanceof DossierListUnreadable) return { outcome: 'failed', detail: UNREADABLE_LIST[error.field] };
        const reread = await ports.getPatient(patientId, signal).catch(() => undefined);
        guard();
        const current = reread && presence(reread);
        if (current?.status === 'conflict') return { outcome: 'conflict', detail: current.detail };
        if (error instanceof DossierVersionConflict) return current ? { outcome: 'already_present' }
            : { outcome: 'conflict', detail: 'La scheda è cambiata: rileggi e riprova.' };
        return current ? { outcome: 'applied' } : unconfirmedWrite(error);
    }
    const after = await boundary(guard, () => ports.getPatient(patientId, signal));
    const reread = after && presence(after);
    return reread ? { outcome: reread.status === 'conflict' ? 'conflict' : 'applied' }
        : { outcome: 'uncertain', detail: 'Scrittura confermata ma non riletta.' };
}

export function eligibleDossierFact(record: DossierRecord, fact: DossierFact, exemptionCodes: ReadonlySet<string>, verifiedOnly = false): boolean {
    if (fact.kind === 'observation' && (verifiedOnly || !record.pendingWrites?.some(claim => claim.factId === fact.factId))) return false;
    if (fact.kind === 'therapy' && (verifiedOnly || fact.decidedBy || !reviewed(record, fact))) return false;
    if (verifiedOnly && fact.values.proposedCode) return false;
    if (fact.decision !== 'accepted' || dossierFactBlockers(fact, { exemptionCodes }).length) return false;
    return !isWrittenOutcome(latestAppliedOutcome(record, fact.factId)?.outcome);
}

/**
 * Applica i fatti accettati di un documento. Per ogni fatto:
 * 1. autorizzazione (claim) persistita con CAS sull'esatta revisione e impronta del fatto;
 * 2. lookup, poi nuova rilettura del record dossier subito prima di ogni invio (anche per ogni voce);
 * 3. scrittura con il writer ordinario e rilettura su tutti i campi del payload;
 * 4. registro con l'impronta della revisione scritta e rilascio del claim (CAS).
 * Il claim non rende atomici browser e writer: impedisce alla revisione dossier di cambiare
 * il fatto mentre la scrittura è in volo e rende recuperabile un esito interrotto.
 */
export async function applyDossierDocument(
    ports: DossierPorts,
    input: { patientId: string; attachmentId: string; expected: DossierCurrentness; signal: AbortSignal; isCurrent: () => boolean; verifiedOnly?: boolean },
): Promise<DossierApplyResult> {
    return applyInto(openApplication(input.attachmentId), ports, input);
}

function openApplication(attachmentId: string): DossierApplyResult {
    return { attachmentId, outcomes: [], stopped: 'registry', partial: true };
}

function trackVersion(initial: DossierCurrentness, sha256?: string) {
    return { ...initial, sha256, advance() { this.revision += 1; this.freshnessEpoch += 1; } };
}

async function applyInto(result: DossierApplyResult, ports: DossierPorts, input: Parameters<typeof applyDossierDocument>[1], expected = trackVersion(input.expected)) {
    const { patientId, attachmentId, signal } = input;
    const guard = guardOf(signal, input.isCurrent);
    const reread = () => boundary(guard, () => rereadDocument(ports, patientId, attachmentId, signal));
    let claimedElsewhere = false;
    const finish = (stopped: DossierApplyResult['stopped'], admission?: DossierApplyResult['admission']) => {
        result.stopped = stopped;
        if (admission) result.admission = admission;
        result.partial = claimedElsewhere || stopped !== null || result.outcomes.some(entry => !isWrittenOutcome(entry.outcome));
        return result;
    };
    const first = await reread();
    if (!first || !sameCurrentness(first.attachment.currentness, input.expected)) return finish('stale');
    const physicianTaxCode = await ports.physicianTaxCode?.(signal);
    const patient = await boundary(guard, () => ports.getPatient(patientId, signal));
    if (!patient || first.attachment.patientId !== patientId || !preservationIsCurrent(first.record, first.attachment.currentness?.sourceRef)
        || evaluateDossierRecordIdentity(first.record, patient, physicianTaxCode).blocking) return finish('identity');
    const admission = await storedDossierAdmission(ports, first, signal, guard, true);
    const blocked = admissionBlock(admission, first.record, input.verifiedOnly);
    if (blocked) return finish('identity', blocked);
    const sameAdmittedSource = (doc: NonNullable<Awaited<ReturnType<typeof rereadDocument>>>) =>
        doc.record.source.sha256 === first.record.source.sha256 && sameCurrentness(doc.attachment.currentness, expected);
    const exemptionCodes = await boundary(guard, () => ports.exemptionCodes(signal));
    const extraction = first.record.extraction;
    const documentText = extraction.state === 'extracted' && first.attachment.parseEvidenceArtifactSnapshot
        ? resolveDossierText(first.attachment.parseEvidenceArtifactSnapshot, first.record) : null;
    const textHash = documentText !== null ? await ports.sha256(new TextEncoder().encode(documentText)) : null;
    guard();
    const verifiedText = (record: DossierRecord) => record.extraction.state === 'extracted'
        && textHash === record.extraction.text.sha256 ? documentText : null;
    const check = dossierFieldRecheck(exemptionCodes);
    const referencesByRecord = new WeakMap<DossierRecord, ReturnType<typeof dossierCdaReferences>>();
    const canProcess = (record: DossierRecord, fact: DossierFact, purpose: 'inspect' | 'send') => {
        if (!eligibleDossierFact(record, fact, exemptionCodes, input.verifiedOnly)) return false;
        if (fact.kind === 'observation') return purpose === 'inspect';
        const units = record.extraction.state === 'extracted' ? record.extraction.units : [];
        const text = verifiedText(record);
        const references = referencesByRecord.get(record) ?? dossierCdaReferences(record.cda, record.extraction.stepMap);
        referencesByRecord.set(record, references);
        return cdaFactIsSupported(fact, record.cda, text, units, references.sections, references.documentDate)
            && (fact.decidedBy !== 'accept_verified' || purpose === 'inspect' && record.pendingWrites?.some(claim => claim.factId === fact.factId)
                || check(fact, text, units, record.documentDate?.value) === fact);
    };
    const manualSection = async (fact: DossierFact) => {
        if (fact.origin !== 'parser:cda' || !fact.cdaEvidence || !ports.acquisition || ports.sessionSignal().aborted) return true;
        const receipt = await boundary(guard, () => loadDossierAcquisition(ports, input));
        return !receipt?.items.some(item => item.status !== 'review' && item.status !== 'excluded'
            && item.source?.xml && fact.cdaEvidence?.sectionId ===
                `cda2:v1:${receipt.sourceSha256}:${item.source.xml.attachmentSha256}:${item.source.xml.path}`);
    };
    const planned = first.record.facts.filter(fact => canProcess(first.record, fact, 'inspect')).map(fact => fact.factId);
    claimedElsewhere = first.record.facts.some(fact => fact.kind === 'observation' && fact.decision === 'accepted'
        && !planned.includes(fact.factId) && !isWrittenOutcome(latestAppliedOutcome(first.record, fact.factId)?.outcome))
        || Boolean(first.record.pendingWrites?.some(claim => !planned.includes(claim.factId)));
    for (const factId of planned) {
        // 1. Autorizzazione persistita.
        let doc = await reread();
        if (!doc || !sameAdmittedSource(doc) || !preservationIsCurrent(doc.record, doc.attachment.currentness?.sourceRef)) return finish('stale');
        let fact = doc.record.facts.find((item) => item.factId === factId);
        if (!fact || !canProcess(doc.record, fact, 'inspect') || !await manualSection(fact)) continue;
        let claim = doc.record.pendingWrites?.find((item) => item.factId === factId);
        const resuming = Boolean(claim);
        const inspectOnly = resuming && !canProcess(doc.record, fact, 'send');
        const target = DOSSIER_FACT_TARGET[fact.kind];
        const codeTarget = target === 'patient_diagnoses' || target === 'patient_exemptions';
        if (!claim) {
            const recordId = codeTarget ? null : fact.recordId ?? ports.newId();
            const claimed: DossierFact = codeTarget ? fact : { ...fact, recordId: recordId! };
            claim = { factId, recordId, factFingerprint: dossierFactFingerprint(claimed), at: ports.now().toISOString() };
            try {
                await persistRecord(ports, doc.attachment, { ...doc.record, updatedAt: ports.now().toISOString(),
                    facts: doc.record.facts.map((item) => item.factId === factId ? claimed : item),
                    pendingWrites: [...(doc.record.pendingWrites ?? []), claim] }, guard);
                expected.advance();
            } catch (error) {
                if (error instanceof DossierAbortedError) throw error;
                if (error instanceof DossierReviewNotice) return finish('refused');
                return finish(error instanceof DossierVersionConflict ? 'stale' : 'registry');
            }
            doc = await reread();
            if (!doc) return finish('stale');
            fact = doc.record.facts.find((item) => item.factId === factId);
            if (!fact) return finish('stale');
        }
        const activeClaim = claim;
        const release = (entry: DossierAppliedEntry | null) => releaseClaim(ports, patientId, attachmentId, expected, activeClaim, entry, signal, guard);
        if (fact.kind !== 'observation' && dossierFactFingerprint(fact) !== activeClaim.factFingerprint) {
            // Il fatto è cambiato fuori dalla revisione dossier: non si scrive per la nuova revisione.
            // Se un invio precedente era in volo, il registro lo attribuisce alla revisione autorizzata.
            const previous = activeClaim.recordId ? await (async () => {
                for (const table of ['therapies', 'observations', 'entries', 'service_prescriptions', 'prosthetic_prescriptions'] as const) {
                    const found = await boundary(guard, () => ports.getRecord(table, activeClaim.recordId!, patientId, signal));
                    if (found) return found;
                }
                return undefined;
            })() : undefined;
            const entry: DossierAppliedEntry | null = previous || codeTarget ? { factId, target, recordId: activeClaim.recordId,
                outcome: previous ? 'conflict' : 'uncertain', at: ports.now().toISOString(), factFingerprint: activeClaim.factFingerprint,
                detail: previous ? 'Record scritto per una revisione precedente del fatto: verifica nella scheda.'
                    : 'Il fatto è cambiato con una scrittura sulla scheda forse in corso: verifica nella scheda.' } : null;
            if (entry) result.outcomes.push(entry);
            const released = await release(entry?.outcome === 'uncertain' ? { ...entry, outcome: 'conflict' } : entry);
            return finish(released === null ? 'registry' : 'stale');
        }
        // 2. Riautorizzazione subito prima di ogni invio.
        const authorize = async (): Promise<boolean> => {
            if (inspectOnly) return false;
            const fresh = await reread();
            const linked = await boundary(guard, () => ports.getPatient(patientId, signal));
            const freshFact = fresh?.record.facts.find((item) => item.factId === factId);
            return Boolean(fresh && sameAdmittedSource(fresh) && linked && !evaluateDossierRecordIdentity(fresh.record, linked, await ports.physicianTaxCode?.(signal)).blocking
                && freshFact && canProcess(fresh.record, freshFact, 'send') && await manualSection(freshFact) && hasWriteClaim(fresh.record, activeClaim)
                && dossierFactFingerprint(freshFact) === activeClaim.factFingerprint && freshFact.decision === 'accepted'
                && preservationIsCurrent(fresh.record, fresh.attachment.currentness?.sourceRef));
        };
        let write: WriteResult | 'unauthorized';
        if (fact.kind === 'observation') {
            await boundary(guard, () => ports.getRecord('observations', activeClaim.recordId!, patientId, signal));
            write = 'unauthorized';
        } else if (codeTarget) {
            write = await applyPatientCode(ports, attachmentId, doc.record.source.fileName, patientId, fact, signal, guard, authorize);
        } else {
            const text = verifiedText(doc.record);
            const spec = recordFor(fact, patientId, attachmentId, ports.now(), text)!;
            let presence;
            if (fact.kind === 'therapy') {
                const current = await boundary(guard, () => ports.currentRecords(patientId, signal));
                presence = currentPresence(fact, factId, { ...current, therapies: current.therapies.filter(row => row.id !== activeClaim.recordId
                    && (row.status === 'active' && fact.values.status === 'active' || sameDay(row.startDate, fact.values.startDate) && sameDosage(row.dosage, fact.values.dosage))) });
            }
            write = presence ? { outcome: presence.status, detail: presence.detail } : fact.values.textSource === 'document' && !text
                ? { outcome: 'failed', detail: 'Testo del documento non verificabile: voce non scritta.' }
                : await writeIdempotent(ports, spec, activeClaim.recordId!, patientId, signal, guard, authorize);
            if (write !== 'unauthorized' && write.outcome === 'applied' && fact.kind === 'service_prescription') {
                for (const [index, name] of dossierServiceItems(fact.values.items).entries()) {
                    const itemId = `${activeClaim.recordId}-item-${index + 1}`;
                    const record = { id: itemId, patientId, prescriptionId: activeClaim.recordId, ordinal: index + 1, status: 'prescribed',
                        category: dossierServiceItemCategory(name), serviceName: name, matchStatus: 'unmatched', version: 1, createdAt: ports.now() };
                    const fields = { patientId: 'exact', prescriptionId: 'exact', ordinal: 'exact', status: 'exact', category: 'exact', serviceName: 'text' } as const;
                    const matches = payloadMatcher(fields, record);
                    const matchesLegacy = payloadMatcher(fields, { ...record, category: fact.values.category });
                    let reconciling = resuming;
                    const item = await writeIdempotent(ports, { table: 'service_prescription_items', record,
                        matches: stored => matches(stored) || reconciling && matchesLegacy(stored) },
                    itemId, patientId, signal, guard, () => { reconciling = false; return authorize(); });
                    if (item === 'unauthorized') { write = inspectOnly ? item : { outcome: 'uncertain', detail: `Prescrizione scritta; voce ${index + 1} non autorizzata: il fatto è cambiato.` }; break; }
                    if (item.outcome !== 'applied') { write = { outcome: item.outcome === 'conflict' ? 'conflict' : 'uncertain', detail: `Voce ${index + 1}: ${item.detail ?? item.outcome}` }; break; }
                }
            }
        }
        const review = inspectOnly && write === 'unauthorized';
        if (review) {
            write = { outcome: 'uncertain', detail: fact.kind === 'observation' ? 'Invio senza ricevuta. Controlla il risultato in Parametri.'
                : 'La fonte non basta più per completare la scrittura. Controlla la scheda e il documento.' };
        } else if (resuming && write !== 'unauthorized' && (write.outcome === 'failed' || inspectOnly && write.outcome === 'conflict')) {
            write = { ...write, outcome: 'uncertain' };
        }
        if (write === 'unauthorized') return finish(!resuming && await release(null) === null ? 'registry' : 'stale');
        const entry: DossierAppliedEntry = { factId, target, recordId: activeClaim.recordId, at: ports.now().toISOString(),
            ...write, ...(review ? { reviewClaimAt: activeClaim.at } : {}), factFingerprint: activeClaim.factFingerprint };
        result.outcomes.push(entry);
        // 4. Registro e rilascio, con CAS; un conflitto rilegge e ritenta una volta.
        if (!await release(entry)) return finish('registry');
    }
    return finish(null);
}

function hasWriteClaim(record: DossierRecord, claim: DossierWriteClaim) {
    return Boolean(record.pendingWrites?.some(item => item.factId === claim.factId && item.factFingerprint === claim.factFingerprint
        && item.recordId === claim.recordId && item.at === claim.at));
}

async function releaseClaim(
    ports: DossierPorts, patientId: string, attachmentId: string, expected: ReturnType<typeof trackVersion>, claim: DossierWriteClaim, entry: DossierAppliedEntry | null,
    signal: AbortSignal, guard: Guard,
): Promise<boolean | null> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const fresh = await boundary(guard, () => rereadDocument(ports, patientId, attachmentId, signal));
        if (!fresh) return false;
        const last = latestAppliedOutcome(fresh.record, claim.factId);
        const same = last && last.factFingerprint === claim.factFingerprint && last.recordId === claim.recordId;
        if (!hasWriteClaim(fresh.record, claim)) return Boolean(same && isWrittenOutcome(last.outcome) && isWrittenOutcome(entry?.outcome));
        if (same && last.outcome === 'uncertain' && entry?.outcome === 'uncertain' && last.detail === entry.detail && last.reviewClaimAt === entry.reviewClaimAt) return true;
        try {
            // Un esito incerto tiene il claim: la ripresa rilegge il record prima di qualunque nuovo invio.
            const keep = entry?.outcome === 'uncertain';
            await persistRecord(ports, fresh.attachment, { ...fresh.record, updatedAt: ports.now().toISOString(),
                applied: entry ? [...fresh.record.applied, entry] : fresh.record.applied,
                pendingWrites: keep ? fresh.record.pendingWrites : (fresh.record.pendingWrites ?? []).filter((item) => item.factId !== claim.factId) }, guard);
            expected.advance();
            return true;
        } catch (error) {
            if (error instanceof DossierAbortedError) throw error;
            if (!(error instanceof DossierVersionConflict)) return error instanceof DossierReviewNotice ? false : null;
        }
    }
    return false;
}

// Accettazione in blocco del verificato (ADR 0176)

type BulkCounts = ReturnType<typeof preparedBulkDecisions>['counts'];

export interface DossierBulkResult extends BulkCounts {
    documents: number;
    residualAcknowledged: number;
    applied: DossierApplyResult[];
    skipped: number;
    unverified?: { step: 'reread'; attachmentId?: never } | { step: 'decisions' | 'writes' | 'completion'; attachmentId: string };
}

type BulkInput = { patientId: string; signal: AbortSignal; isCurrent: () => boolean; includeSummaries?: boolean;
    attachmentSources?: ReadonlyMap<string, string>; selection?: readonly DossierDocumentView[] };

function bulkContext(view: DossierPatientView) {
    const conflicted = new Set([...view.assessments].flatMap(([ref, assessment]) => assessment.status === 'conflict' ? [ref, ...assessment.relatedFactRefs] : []));
    const documentNames = Object.fromEntries(view.documents.map((document) => [document.attachment.id, document.record.source.fileName]));
    return { conflicted, documentNames, exemptionCodes: view.exemptionCodes, assessment: (ref: string) => view.assessments.get(ref) };
}

export async function acceptVerifiedAndApply(ports: DossierPorts, input: BulkInput): Promise<DossierBulkResult> {
    const guard = guardOf(input.signal, input.isCurrent);
    const result: DossierBulkResult = { documents: 0, accepted: 0, alreadyPresent: 0, superseded: 0, setAside: 0, leftPending: 0, residualAcknowledged: 0, applied: [], skipped: 0 };
    const view = await boundary(guard, () => loadPatientDossier(ports, input.patientId, input.signal));
    if (!view) throw new DossierStaleError();
    try { await decideAndApply(result, view, ports, input, guard); }
    catch (error) { guard(); if (error instanceof DossierAbortedError || !result.unverified) throw error; }
    if (result.unverified) result.skipped += 1;
    return result;
}

async function decideAndApply(result: DossierBulkResult, view: DossierPatientView, ports: DossierPorts, input: BulkInput, guard: Guard): Promise<void> {
    const { patientId, signal, isCurrent, attachmentSources, includeSummaries = false } = input;
    const reload = async () => {
        result.unverified = { step: 'reread' };
        const current = await boundary(guard, () => loadPatientDossier(ports, patientId, signal));
        if (!current) throw new Error('Scheda non riletta.');
        return current;
    };
    const selected = new Map((input.selection ?? view.documents)
        .filter(({ attachment, record }) => record.identity.verification !== 'physician' && (!attachmentSources || attachmentSources.get(attachment.id) === record.source.sha256))
        .map(({ attachment, record }) => [attachment.id, trackVersion(attachment.currentness!, record.source.sha256)]));
    const skip = (id: string) => { selected.delete(id); result.skipped += 1; };
    const remaining = (current: DossierPatientView) => {
        const available = new Map(current.documents.filter(doc => doc.preservationCurrent && doc.record.identity.verification !== 'physician'
            && !doc.coverage.gaps.includes('identity_conflict') && sameCurrentness(doc.attachment.currentness, selected.get(doc.attachment.id)))
            .map(doc => [doc.attachment.id, doc.record.source.sha256]));
        for (const [id, source] of selected) if (available.get(id) !== source.sha256) skip(id);
        return current.documents.filter(doc => selected.has(doc.attachment.id));
    };
    const context = bulkContext(view);
    const acceptedElsewhere = new Set(view.documents.flatMap((document) => document.record.facts
        .filter((fact) => fact.decision === 'accepted' || fact.decision === 'already_present').map((fact) => dossierFactRef(document.attachment.id, fact.factId))));
    const setAsideElsewhere = new Set<string>();
    const save = async (step: 'decisions' | 'completion', { attachment }: DossierDocumentView, change: (record: DossierRecord) => DossierRecord) => {
        result.unverified = { step, attachmentId: attachment.id };
        try {
            await boundary(guard, () => saveDossierReview(ports, { patientId, attachmentId: attachment.id, expected: attachment.currentness!, signal, isCurrent, change }));
            return true;
        } catch (error) {
            if (!(error instanceof DossierReviewNotice)) throw error;
            skip(attachment.id);
            return false;
        }
    };
    const mayAcknowledge = (document: DossierDocumentView, decision: { acknowledgeResidual: boolean }) =>
        decision.acknowledgeResidual && document.record.residualReview.state !== 'acknowledged' && !document.residual.some(segment => segment.unreadRow);
    const reviewed = (document: DossierDocumentView, record: DossierRecord, decision: Pick<ReturnType<typeof preparedBulkDecisions>, 'facts' | 'acknowledgeResidual'>, note: string): DossierRecord =>
        ({ ...record, facts: decision.facts, residualReview: mayAcknowledge(document, decision)
            ? { state: 'acknowledged', at: ports.now().toISOString(), note } : record.residualReview });
    for (const document of remaining(view)) {
        const decide = (record: DossierRecord) => preparedBulkDecisions({ ...context,
            record: recheckUnwrittenPreparedFacts(record, document.textVerified ? document.text : null, context.exemptionCodes),
            documentKey: document.attachment.id, acceptedElsewhere, setAsideElsewhere, includeSummaries });
        const preview = decide(document.record);
        const acknowledge = mayAcknowledge(document, preview);
        result.documents += 1;
        if (!acknowledge && ![preview.counts.accepted, preview.counts.alreadyPresent, preview.counts.superseded, preview.counts.setAside].some(Boolean)) {
            result.leftPending += preview.counts.leftPending;
            continue;
        }
        let decided = preview;
        if (!await save('decisions', document, fresh => {
            decided = decide(fresh);
            return reviewed(document, fresh, decided, 'Sintesi accettata; pagine dichiarate lette coerenti con il testo conservato.');
        })) continue;
        selected.get(document.attachment.id)!.advance();
        result.residualAcknowledged += Number(mayAcknowledge(document, decided));
        for (const ref of decided.accepted) acceptedElsewhere.add(ref);
        for (const ref of decided.setAside) setAsideElsewhere.add(ref);
        result.accepted += decided.counts.accepted; result.alreadyPresent += decided.counts.alreadyPresent;
        result.superseded += decided.counts.superseded; result.setAside += decided.counts.setAside; result.leftPending += decided.counts.leftPending;
    }
    const hasPrepared = (record: DossierRecord) => record.facts.some((fact) => fact.origin === 'prepared');
    const fresh = await reload();
    for (const document of remaining(fresh)) {
        const { id: attachmentId, currentness } = document.attachment;
        if (!hasPrepared(document.record) || !document.record.facts.some(fact => eligibleDossierFact(document.record, fact, fresh.exemptionCodes, true))) continue;
        const applied = openApplication(attachmentId);
        result.unverified = { step: 'writes', attachmentId };
        result.applied.push(applied);
        await applyInto(applied, ports, { patientId, attachmentId, expected: currentness!, signal, isCurrent, verifiedOnly: true }, selected.get(attachmentId)!);
        guard();
        if (applied.stopped === 'registry' || applied.outcomes.some(entry => entry.outcome === 'uncertain' && !entry.reviewClaimAt)) return;
        if (applied.stopped) selected.delete(attachmentId);
    }
    const after = await reload();
    const afterContext = bulkContext(after);
    const supersededAfterWrite = (record: DossierRecord, attachmentId: string) => {
        const decided = preparedBulkDecisions({ ...afterContext, record, documentKey: attachmentId, acceptedElsewhere, setAsideElsewhere, includeSummaries });
        const facts = record.facts.map((fact, index) => fact.origin === 'parser:document' && fact.decision === 'pending' && decided.facts[index].decision === 'rejected' ? decided.facts[index] : fact);
        return { facts, superseded: facts.filter((fact, index) => fact !== record.facts[index]).length, acknowledgeResidual: decided.acknowledgeResidual };
    };
    for (const document of remaining(after)) {
        if (!hasPrepared(document.record)) continue;
        const final = supersededAfterWrite(document.record, document.attachment.id);
        const acknowledge = mayAcknowledge(document, final);
        if (!final.superseded && !acknowledge) continue;
        if (!await save('completion', document, record => reviewed(document, record, supersededAfterWrite(record, document.attachment.id),
            'Sintesi scritta e riletta; pagine dichiarate lette coerenti con il testo conservato.'))) continue;
        result.superseded += final.superseded;
        result.leftPending = Math.max(0, result.leftPending - final.superseded);
        result.residualAcknowledged += Number(acknowledge);
    }
    delete result.unverified;
}

async function acquireStoredDocument(ports: DossierPorts, patientId: string, source: DossierDraftSource,
    outcome: Extract<DossierAcquireOutcome, { status: 'stored' | 'reused' }>, signal: AbortSignal, guard: Guard,
    superseded: boolean): Promise<DossierAcquireOutcome> {
    if (!ports.acquisition || !outcome.verified) return outcome;
    const { attachmentId } = outcome;
    const target = { patientId, attachmentId, sourceSha256: source.sha256 };
    const scope = AbortSignal.any([ports.sessionSignal(), signal]);
    const review = (reason: 'source_changed' | 'session_changed' | 'write_failed' | 'comparison_changed' | 'superseded_version') =>
        ({ ...outcome, acquisition: { ...target, revision: 0, items: [dossierReview(reason)] } });
    guard();
    if (superseded) return review('superseded_version');
    if (scope.aborted) return review('session_changed');
    const attachment = (await boundary(guard, () => ports.listAttachments(patientId, scope))).find(item => item.id === attachmentId);
    if (!attachment?.currentness) return review('source_changed');
    const stored = readDossierRecord(attachment.parseEvidenceArtifactSnapshot);
    if (stored.status !== 'present' || stored.record.pendingWrites?.length) return review('comparison_changed');
    const bytes = await readDossierAcquisitionSource(ports, { ...target, signal: scope });
    if (!bytes) return review('source_changed');
    try {
        const receipt = await ports.acquisition.run({ ...target, bytes, fileName: source.fileName, expected: attachment.currentness }, scope);
        guard();
        if (!receipt) return review('write_failed');
        const preparedOnly = source.facts.filter(fact => fact.origin === 'prepared' && !fact.cdaEvidence);
        return { ...outcome, acquisition: { ...receipt, items: [...receipt.items,
            ...preparedOnly.map(fact => dossierReview('model_only', fact.factId))] } };
    } catch {
        guard();
        return review(scope.aborted ? 'session_changed' : 'write_failed');
    } finally { bytes.fill(0); }
}

async function resumeStoredDocument(ports: DossierPorts, patientId: string, source: DossierDraftSource,
    outcome: DossierAcquireOutcome, signal: AbortSignal, guard: Guard, superseded: boolean): Promise<DossierAcquireOutcome> {
    const attachments = await boundary(guard, () => ports.listAttachments(patientId, signal));
    const stored = recordsBySha(attachments).get(source.sha256);
    if (!stored) return outcome;
    return acquireStoredDocument(ports, patientId, source, { key: source.key, status: 'reused',
        attachmentId: stored.id, verified: true }, signal, guard, superseded);
}
