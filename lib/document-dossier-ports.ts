'use client';

import { ApiConflictError, ApiWriteRejectedError, captureAttachmentWritePrecondition, db, type Attachment, type Patient } from './db';
import { parseClinicalDate } from './clinical-date';
import { AttachmentCollectionChangedError, AttachmentCollectionView } from './attachment-collection-client';
import { decodeBase64, encodeBase64 } from './security/attachment-file-envelope';
import { isLockedDataPlaceholder, LOCKED_DATA_PLACEHOLDER } from './locked-field-guard';
import { readEncryptedList } from './encrypted-list';
import { notifyReportWaits } from './hooks/use-report-waits';
import { checkWhoCode } from './icd-code-check-client';
import { entryFactRef, DossierCollectionChanged, DossierListUnreadable, DossierReviewNotice, DossierVersionConflict, DossierWriteRejected,
    type DossierAttachmentMeta, type DossierPatient, type DossierPatientCode, type DossierPorts, type DossierRecordTable } from './document-dossier-session';
import { readDossierOriginEvidence } from './domain/documents/dossier-admission';
import { dossierCdaSchema } from './domain/documents/pdf-cda-source';
import { ATTACHMENT_EXTRACTION_MAX_SOURCE_BYTES } from './domain/documents/attachment-extraction-projection-protocol';
import { readDossierStepMap } from './domain/documents/dossier-step-map';
import { acquireVerifiedDocument, loadAcquisition, withdrawAcquisition } from './dossier-acquisition-client';
import { unreadableClinicalRow, type DossierHostExtraction } from './domain/documents/dossier-import';
import { readDossierPrescriptionProfiles } from './domain/documents/dossier-prescription';

const EXTRACTION_ENDPOINT = '/api/documents/dossier-extraction';
const CREATE_REQUEST_LIMIT = 25 * 1024 * 1024;
const UPDATE_REQUEST_LIMIT = 4 * 1024 * 1024 - 64 * 1024;

const toHex = (buffer: ArrayBuffer) => Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
const day = (value: unknown) => {
    const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
    return date && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : '';
};

const tableFor = (name: DossierRecordTable) => ({
    therapies: db.therapies, observations: db.observations, entries: db.entries, service_prescriptions: db.servicePrescriptions,
    service_prescription_items: db.servicePrescriptionItems, prosthetic_prescriptions: db.prostheticPrescriptions,
})[name];

function patientView(patient: Patient): DossierPatient {
    const diagnoses = readEncryptedList<NonNullable<Patient['diagnoses']>[number]>(patient.diagnoses);
    const exemptions = readEncryptedList(patient.exemptions);
    return {
        id: patient.id, firstName: patient.firstName, lastName: patient.lastName, taxCode: patient.taxCode ?? '',
        ...(patient.birthDate ? { birthDate: day(patient.birthDate) } : {}), ...(typeof patient.version === 'number' ? { version: patient.version } : {}),
        diagnoses: diagnoses ? diagnoses.map((item) => ({ ...(item.attestation && { attestation: item.attestation }), code: item.code ?? '', description: item.description ?? '',
            system: item.system ?? '', date: parseClinicalDate(item.date)?.toISOString() ?? '' })) : null,
        exemptions: exemptions ? exemptions.filter((code): code is string => typeof code === 'string') : null,
    };
}

function attachmentMeta(item: Attachment): DossierAttachmentMeta {
    const unreadable = isLockedDataPlaceholder(item.parseEvidenceArtifactSnapshot);
    return { id: item.id, patientId: item.patientId, name: item.name, size: item.size, type: item.type,
        ...(unreadable ? { artifactUnreadable: true } : item.parseEvidenceArtifactSnapshot ? { parseEvidenceArtifactSnapshot: item.parseEvidenceArtifactSnapshot } : {}),
        ...(item.currentness ? { currentness: item.currentness } : {}) };
}

function dataUrl(type: string, bytes: Uint8Array): string { return `data:${type || 'application/octet-stream'};base64,${encodeBase64(bytes)}`; }

export function createDossierPorts(): DossierPorts {
    return {
        sessionSignal: () => db.getSessionReadSignal(),
        acquisition: { load: loadAcquisition, withdraw: withdrawAcquisition, run: acquireVerifiedDocument },
        async icd11Title(code, signal) {
            const result = await checkWhoCode(code, undefined, signal);
            return result.entry?.stemTitle ?? null;
        },
        async renderSeparation(bytes, pages, signal) {
            const partition = pages.map(group => group.join(',')).join(';');
            for (let attempt = 0; attempt < 3; attempt += 1) {
                try {
                    const response = await fetch(EXTRACTION_ENDPOINT, { method: 'POST', cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal,
                        headers: { 'Content-Type': 'application/octet-stream', 'X-Dossier-Page-Partition': partition }, body: new Uint8Array(bytes) });
                    if (response.status === 503) continue;
                    if (!response.ok) return null;
                    const value = await response.json();
                    if (value?.status !== 'separated' || !Array.isArray(value.originals) || value.originals.length !== pages.length
                        || !value.originals.every((item: unknown) => typeof item === 'string' && item.startsWith('JVBERi0'))
                        || value.originals.reduce((sum: number, item: string) => sum + item.length, 0)
                            > Math.ceil(ATTACHMENT_EXTRACTION_MAX_SOURCE_BYTES / 3) * 4 + 4 * pages.length) return null;
                    return value.originals.map(decodeBase64);
                } catch (error) {
                    if (signal.aborted) throw error;
                    return null;
                }
            }
            return null;
        },
        async extract(bytes, signal): Promise<DossierHostExtraction | { status: 'busy' }> {
            try {
                const response = await fetch(EXTRACTION_ENDPOINT, { method: 'POST', cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal,
                    headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(bytes) });
                if (response.status === 503) return { status: 'busy' };
                if (!response.ok) return { status: 'failed', detail: 'admission_unavailable' };
                const value = await response.json() as DossierHostExtraction;
                const cda = value?.cda === undefined ? undefined : dossierCdaSchema.safeParse(value.cda);
                const stepMap = readDossierStepMap(value?.stepMap);
                const prescriptionProfiles: DossierHostExtraction['prescriptionProfiles'] = value?.prescriptionProfiles === undefined ? undefined
                    : readDossierPrescriptionProfiles(value.prescriptionProfiles) ?? 'invalid';
                const originEvidence = readDossierOriginEvidence(value?.originEvidence);
                const provenance = {
                    ...(originEvidence ? { originEvidence } : {}),
                    ...(cda ? { cda: cda.success ? cda.data : { status: 'abstained', reason: 'unavailable' } as const } : {}),
                    ...(stepMap ? { stepMap } : {}),
                    ...(prescriptionProfiles ? { prescriptionProfiles } : {}),
                };
                if (value?.status === 'extracted' && typeof value.markdown === 'string') {
                    const ocr = value.ocr && Number.isSafeInteger(value.ocr.pageCount) && Number.isSafeInteger(value.ocr.ocrPageCount) ? value.ocr : null;
                    return { status: 'extracted', markdown: value.markdown, ocr, ...provenance };
                }
                return value?.status === 'failed' && typeof value.detail === 'string' ? { status: 'failed', detail: value.detail, ...provenance } : { status: 'failed', detail: 'admission_unavailable' };
            } catch (error) {
                if (signal.aborted) throw error;
                return { status: 'failed', detail: 'admission_unavailable' };
            }
        },
        async sha256(bytes) { return toHex(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))); },
        async physicianTaxCode(signal) {
            const response = await fetch('/api/auth/profile', { signal, cache: 'no-store' });
            if (!response.ok) throw new Error('Profilo medico non disponibile.');
            const profile = await response.json();
            return typeof profile.doctorTaxCode === 'string' ? profile.doctorTaxCode : null;
        },
        async listPatients(signal) {
            const patients = await db.patients.toArray({ signal, rejectAuthUnavailable: true });
            return patients.filter((patient) => !patient.deletedAt && !patient.isArchived).map(patientView);
        },
        async getPatient(id, signal) {
            const patient = await db.patients.get(id, { signal });
            return patient && !patient.deletedAt ? patientView(patient) : undefined;
        },
        async appendPatientCode(id, version, code: DossierPatientCode) {
            const current = await db.patients.get(id);
            if (!current || current.deletedAt) throw new DossierWriteRejected(404);
            if (current.version !== version) throw new DossierVersionConflict();
            const field = 'diagnosis' in code ? 'diagnoses' : 'exemptions';
            const list = readEncryptedList(current[field]);
            if (!list) throw new DossierListUnreadable(field);
            const change = 'diagnosis' in code
                ? { diagnoses: [...list, { ...code.diagnosis, date: parseClinicalDate(code.diagnosis.date) }] as Patient['diagnoses'] }
                : { exemptions: [...list, code.exemption] as Patient['exemptions'] };
            try {
                await db.patients.update(id, { version, ...change });
            } catch (error) {
                if (error instanceof ApiConflictError) throw new DossierVersionConflict();
                throw new DossierWriteRejected(null);
            }
        },
        async listAttachments(patientId, signal) {
            const rows = await db.attachments.query({ patientId, metadataOnly: true }).toArray({ signal, rejectAuthUnavailable: true });
            return rows.filter((row) => row.patientId === patientId).map(attachmentMeta);
        },
        async readAttachmentBytes(id, patientId, signal) {
            const file = await db.attachments.get(id, { signal });
            if (!file || file.patientId !== patientId || typeof file.data !== 'string' || isLockedDataPlaceholder(file.data)) return null;
            const header = /^data:[^,]{0,512};base64,/iu.exec(file.data);
            if (!header) return null;
            try { return decodeBase64(file.data.slice(header[0].length)); } catch { return null; }
        },
        async createAttachment(input, seen, closes = []) {
            const collection = AttachmentCollectionView.capture(input.patientId, seen.map((item) => ({ id: item.id, patientId: item.patientId, currentness: item.currentness })));
            try {
                await db.attachments.add({ id: input.id, patientId: input.patientId, name: input.name, type: input.type, size: input.size,
                    path: `uploads/${input.name}`, data: dataUrl(input.type, input.bytes), parseEvidenceArtifactSnapshot: input.parseEvidenceArtifactSnapshot,
                    createdAt: new Date() }, { attachmentCollection: collection, closes });
            } catch (error) {
                if (error instanceof AttachmentCollectionChangedError) throw new DossierCollectionChanged();
                throw error;
            } finally { if (closes.length) notifyReportWaits(); }
        },
        async updateArtifact(attachment, snapshot) {
            const attachmentPrecondition = captureAttachmentWritePrecondition({ id: attachment.id, patientId: attachment.patientId, currentness: attachment.currentness });
            try {
                await db.attachments.update(attachment.id, { parseEvidenceArtifactSnapshot: snapshot }, { attachmentPrecondition });
            } catch (error) {
                if (!(error instanceof ApiWriteRejectedError)) throw error;
                if (error.attachmentChanged) throw new DossierVersionConflict();
                throw new DossierReviewNotice('Il server ha rifiutato il salvataggio. Rileggi il dossier.');
            }
        },
        async measureCreate(input) {
            const prepared = await db.attachments.prepareWritePayload({ name: input.name, path: `uploads/${input.name}`,
                data: dataUrl(input.type, input.bytes), parseEvidenceArtifactSnapshot: input.parseEvidenceArtifactSnapshot });
            const original = String(prepared.data ?? '').length;
            const artifact = String(prepared.parseEvidenceArtifactSnapshot ?? '').length;
            return { original, artifact, request: original + artifact + String(prepared.name ?? '').length + String(prepared.path ?? '').length + 4096 };
        },
        async measureArtifact(snapshot) {
            const prepared = await db.attachments.prepareWritePayload({ parseEvidenceArtifactSnapshot: snapshot }, true);
            return String(prepared.parseEvidenceArtifactSnapshot ?? '').length + 1024;
        },
        async getRecord(table, id, patientId, signal) {
            const rows = await tableFor(table).query({ patientId }).toArray({ signal, rejectAuthUnavailable: true });
            const record = (rows as unknown as Array<Record<string, unknown>>).find((row) => row.id === id);
            return record && record.patientId === patientId ? record : undefined;
        },
        async confirmTherapy({ patientId, drugName, activePrinciple, dosage, startDate, endDate, status, reportedOn, reportSource }, signal) {
            const response = await fetch('/api/therapies', { method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ dossierReview: true, patientId, drugName, activePrinciple, dosage, startDate, endDate, status, reportedOn, reportSource }) });
            if (!response.ok) throw new DossierWriteRejected(response.status);
            return (await response.json()).id;
        },
        async createRecord(table, record) {
            try {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                await (tableFor(table) as any).add(table === 'therapies' ? { ...record, dossierReview: 'commit' } : record);
            } catch (error) {
                const status = /: (\d{3}) /u.exec(error instanceof Error ? error.message : '')?.[1];
                throw new DossierWriteRejected(status ? Number(status) : null);
            }
        },
        async currentRecords(patientId, signal) {
            const options = { signal, rejectAuthUnavailable: true };
            const [patient, therapies, observations, entries, servicePrescriptions, items, prosthetic] = await Promise.all([
                db.patients.get(patientId, { signal }),
                db.therapies.query({ patientId }).toArray(options),
                db.observations.query({ patientId }).toArray(options),
                db.entries.query({ patientId }).toArray(options),
                db.servicePrescriptions.query({ patientId }).toArray(options),
                db.servicePrescriptionItems.query({ patientId }).toArray(options),
                db.prostheticPrescriptions.query({ patientId }).toArray(options),
            ]);
            const view = patient ? patientView(patient) : null;
            const byOrder = Map.groupBy(items.filter(item => item.patientId === patientId), item => item.prescriptionId);
            const own = <T extends { patientId?: string; deletedAt?: Date | null }>(rows: T[]) => rows.filter((row) => row.patientId === patientId && !row.deletedAt);
            return {
                diagnoses: view?.diagnoses?.map((item) => ({ ...item, date: item.date.slice(0, 10) })) ?? [],
                exemptions: view?.exemptions ? [...view.exemptions] : [],
                therapies: own(therapies).map((item) => ({ id: item.id, version: item.version, drugName: item.drugName, activePrinciple: item.activePrinciple, atc: item.atc, aic: item.aic, dosage: item.dosage, status: item.status, startDate: day(item.startDate), endDate: day(item.endDate) })),
                observations: own(observations).map((item) => ({ id: item.id, code: item.code, display: item.display, value: String(item.value), unitCode: item.unitCode, observedAt: day(item.observedAt),
                    refLow: item.refLow, refHigh: item.refHigh, refText: item.refText })),
                entries: own(entries).map(({ id, version, metadata, title, date }) => {
                    const dossierFactRef = entryFactRef(metadata);
                    const scale = dossierFactRef ? /^Scala riportata: (.+) = ([^/]+)(?:\/(.+))?$/u.exec(title) : null;
                    return { id, version, dossierFactRef, date: day(date),
                        scaleName: unreadableClinicalRow({ title }) ? LOCKED_DATA_PLACEHOLDER : scale?.[1], scaleTotal: scale?.[2], scaleMax: scale?.[3] };
                }),
                servicePrescriptions: servicePrescriptions.filter((item) => item.patientId === patientId).map((item) => ({ id: item.id, serviceName: item.serviceName,
                    prescribedAt: day(item.prescribedAt), requestReference: item.requestReference, priority: item.priority, clinicalQuestion: item.clinicalQuestion,
                    items: (byOrder.get(item.id) ?? []).map(i => i.serviceName).join('\n') })),
                prostheticPrescriptions: prosthetic.filter((item) => item.patientId === patientId).map((item) => ({ id: item.id, description: item.description, prescribedAt: day(item.prescribedAt), status: item.status, isoCode: item.isoCode })),
            };
        },
        async exemptionCodes(signal) {
            // The plain /api/exemptions list stops at the first 100 codes: the dossier needs all of them.
            const response = await fetch('/api/exemptions?all=1', { cache: 'no-store', signal });
            if (!response.ok) throw new Error(`Exemption catalog unavailable: ${response.status}`);
            const rows: unknown = await response.json();
            if (!Array.isArray(rows)) throw new Error('Exemption catalog unavailable: invalid response');
            return new Set(rows.map((row) => String((row as { code?: unknown })?.code ?? '').toUpperCase()).filter(Boolean));
        },
        newId: () => crypto.randomUUID(),
        now: () => new Date(),
        limits: { createRequestBytes: CREATE_REQUEST_LIMIT, updateRequestBytes: UPDATE_REQUEST_LIMIT },
    };
}
