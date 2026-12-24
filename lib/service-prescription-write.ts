import { rejectLockedFieldWrite } from './locked-field-write-admission';
import { rejectUnreadFieldWrite } from './locked-field-read-proof';
import type { NetworkPatientCommitGuard } from './network-patient-commit-authority';
import { prepareNetworkPatientCommitGuard } from './network-patient-commit-authority';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import {
    servicePrescriptionCreateSchema,
    servicePrescriptionItemCreateSchema,
    servicePrescriptionItemUpdateSchema,
    SERVICE_PRESCRIPTION_SET_MAX_ENTRIES,
    servicePrescriptionSetCreateSchema,
    servicePrescriptionUpdateSchema,
    type ServicePrescriptionCreatePayload,
    type ServicePrescriptionItemCreatePayload,
    type ServicePrescriptionItemUpdatePayload,
    type ServicePrescriptionUpdatePayload,
} from './api-schemas/prescriptions';
import { attachmentExpectedSchema } from './api-schemas/attachments';
import { dbServer } from './db-server';
import { readPatientOpenLoopProjection } from './patient-open-loops-read';
import { updateObservationOperationInTransaction } from './observation-write-operation';
import { activePatients, ofActivePatient } from './patient-lifecycle';
import { firstUnsealedField, unsealedPrescriptionRefusal } from './unsealed-field';
import type { NetworkWriteContext } from './network-write-context';
import { buildPrescriptionVersionConflictPayload, parsePrescriptionExpectedVersion } from './prescription-concurrency';
import { isServicePrescriptionTransitionAllowed, statusTransitionDenial } from './clinical-status-transitions';
import {
    SERVICE_PRESCRIPTION_CATEGORY_SET,
    SERVICE_PRESCRIPTION_ITEM_CONFIDENCE_SET,
    SERVICE_PRESCRIPTION_ITEM_MATCH_STATUS_SET,
    SERVICE_PRESCRIPTION_PRIORITY_SET,
    SERVICE_PRESCRIPTION_SOURCE_SET,
    SERVICE_PRESCRIPTION_STATUS_SET,
    isAllowedPrescriptionValue,
    optionalPrescriptionText,
    optionalPrescriptionTextForUpdate,
    parseOptionalPrescriptionDate,
    parsePrescriptionDate,
} from './prescription-domain';
import { attachments, auditEvents, observations, patients, patientsToAmbulatories, serviceCatalogEntries, servicePrescriptionItems, servicePrescriptions } from './schema';
import {
    listChangedFields,
    parseRedactedMetadata,
    requestIdFromRequest,
    auditContextFromSession,
    withAuditContextMetadata,
    writeAuditEventInTransaction,
    type AuditEventType,
    type AgentAuditProvenance,
    type AuditRedactedMetadata,
} from './security/audit';
import type { ServerSession } from './security/server-session';

export const NETWORK_SERVICE_PRESCRIPTION_READ_CAPABILITY = 'network.replica.readonly-service-prescriptions';
export const NETWORK_SERVICE_PRESCRIPTION_WRITE_CAPABILITY = 'network.replica.write-service-prescriptions';

type MutationResponse =
    | { status: 200; value: { success: true; retained?: number; retainedIds?: string[]; reopenedAs?: string; reportReceivedAt?: Date } }
    | { status: 201; value: { id: string; version: number } }
    | { status: 400 | 401 | 403 | 404 | 409 | 422; value: Record<string, unknown> };

type HostContext = {
    agentProvenance?: AgentAuditProvenance;
    request: Request;
    session: ServerSession;
};

type NetworkPatientContext = NetworkWriteContext & {
    patientId: string;
};

type NetworkPrescriptionContext = NetworkWriteContext & {
    prescriptionId: string;
};

type NetworkItemContext = NetworkWriteContext & {
    itemId: string;
};

function badRequest(error: string): MutationResponse {
    return { status: 400, value: { error } };
}

function hasOwn(input: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(input, key);
}

/* patient admission is checked on the same transaction as the write. */
function activeParentExists(tx: Parameters<Parameters<typeof dbServer.transaction>[0]>[0], patientId: string): boolean {
    return Boolean(tx.select({ id: patients.id }).from(patients)
        .where(and(eq(patients.id, patientId), activePatients())).get());
}

function patientIsInScope(
    tx: Parameters<Parameters<typeof dbServer.transaction>[0]>[0],
    patientId: string,
    scopeAmbulatoryId: string
): boolean {
    const row = tx.select({ patientId: patientsToAmbulatories.patientId })
        .from(patientsToAmbulatories)
        .where(and(
            eq(patientsToAmbulatories.patientId, patientId),
            eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId),
        ))
        .get();
    return Boolean(row);
}

function normalizeServicePrescriptionCreate(
    body: ServicePrescriptionCreatePayload
): { ok: true; values: typeof servicePrescriptions.$inferInsert } | { ok: false; error: string } {
    const patientId = optionalPrescriptionText(body.patientId);
    const serviceName = optionalPrescriptionText(body.serviceName);
    const prescribedAt = parsePrescriptionDate(body.prescribedAt);
    const status = optionalPrescriptionText(body.status) ?? 'prescribed';
    const category = optionalPrescriptionText(body.category) ?? 'other';
    const priority = optionalPrescriptionText(body.priority);
    const source = optionalPrescriptionText(body.source) ?? 'manual';

    if (!patientId || !serviceName || !prescribedAt) return { ok: false, error: 'Missing required service prescription fields' };
    if (!isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_STATUS_SET, status) || !isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_CATEGORY_SET, category) || !isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_SOURCE_SET, source)) {
        return { ok: false, error: 'Unsupported service prescription status, category, or source' };
    }
    if (priority && !isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_PRIORITY_SET, priority)) {
        return { ok: false, error: 'Unsupported service prescription priority' };
    }

    return {
        ok: true,
        values: {
            id: optionalPrescriptionText(body.id) ?? uuidv4(),
            patientId,
            prescribedAt,
            status,
            category,
            priority,
            codeSystem: optionalPrescriptionText(body.codeSystem),
            serviceCode: optionalPrescriptionText(body.serviceCode),
            serviceName,
            clinicalQuestion: optionalPrescriptionText(body.clinicalQuestion),
            provider: optionalPrescriptionText(body.provider),
            scheduledAt: parsePrescriptionDate(body.scheduledAt),
            performedAt: parsePrescriptionDate(body.performedAt),
            reportReceivedAt: parsePrescriptionDate(body.reportReceivedAt),
            outcomeNote: optionalPrescriptionText(body.outcomeNote),
            requestReference: optionalPrescriptionText(body.requestReference),
            source,
            documentRefs: optionalPrescriptionText(body.documentRefs),
            notes: optionalPrescriptionText(body.notes),
            version: 1,
            createdAt: new Date(),
            updatedAt: new Date(),
        },
    };
}

function normalizeServicePrescriptionUpdate(
    body: ServicePrescriptionUpdatePayload
): { ok: true; values: Partial<typeof servicePrescriptions.$inferInsert> } | { ok: false; error: string } {
    const updateData: Partial<typeof servicePrescriptions.$inferInsert> = { updatedAt: new Date() };
    const nullableTextFields = [
        'priority',
        'codeSystem',
        'serviceCode',
        'clinicalQuestion',
        'provider',
        'outcomeNote',
        'requestReference',
        'documentRefs',
        'notes',
    ] as const;

    for (const field of nullableTextFields) {
        if (hasOwn(body, field)) updateData[field] = optionalPrescriptionTextForUpdate(body[field]) as never;
    }

    const prescribedAt = parseOptionalPrescriptionDate(body.prescribedAt);
    if (prescribedAt instanceof Date) updateData.prescribedAt = prescribedAt;
    const scheduledAt = parseOptionalPrescriptionDate(body.scheduledAt);
    if (scheduledAt instanceof Date || scheduledAt === null) updateData.scheduledAt = scheduledAt;
    const performedAt = parseOptionalPrescriptionDate(body.performedAt);
    if (performedAt instanceof Date || performedAt === null) updateData.performedAt = performedAt;
    const reportReceivedAt = parseOptionalPrescriptionDate(body.reportReceivedAt);
    if (reportReceivedAt instanceof Date || reportReceivedAt === null) updateData.reportReceivedAt = reportReceivedAt;

    const serviceName = optionalPrescriptionTextForUpdate(body.serviceName);
    if (hasOwn(body, 'serviceName')) {
        if (!serviceName) return { ok: false, error: 'Service name cannot be empty' };
        updateData.serviceName = serviceName;
    }

    const status = optionalPrescriptionTextForUpdate(body.status);
    if (hasOwn(body, 'status')) {
        if (!isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_STATUS_SET, status)) return { ok: false, error: 'Unsupported service prescription status' };
        updateData.status = status;
    }

    const category = optionalPrescriptionTextForUpdate(body.category);
    if (hasOwn(body, 'category')) {
        if (!isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_CATEGORY_SET, category)) return { ok: false, error: 'Unsupported service prescription category' };
        updateData.category = category;
    }

    const priority = optionalPrescriptionTextForUpdate(body.priority);
    if (hasOwn(body, 'priority')) {
        if (priority && !isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_PRIORITY_SET, priority)) return { ok: false, error: 'Unsupported service prescription priority' };
        updateData.priority = priority;
    }

    const source = optionalPrescriptionTextForUpdate(body.source);
    if (hasOwn(body, 'source')) {
        if (!isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_SOURCE_SET, source)) return { ok: false, error: 'Unsupported service prescription source' };
        updateData.source = source;
    }

    return { ok: true, values: updateData };
}

function normalizeServicePrescriptionItemCreate(
    body: ServicePrescriptionItemCreatePayload,
    parent: { patientId: string }
): { ok: true; values: typeof servicePrescriptionItems.$inferInsert } | { ok: false; error: string } {
    const prescriptionId = optionalPrescriptionText(body.prescriptionId);
    const serviceName = optionalPrescriptionText(body.serviceName);
    const status = optionalPrescriptionText(body.status) ?? 'prescribed';
    const category = optionalPrescriptionText(body.category);
    const matchStatus = optionalPrescriptionText(body.matchStatus) ?? 'unmatched';
    const confidence = optionalPrescriptionText(body.confidence);

    if (!prescriptionId || !serviceName) return { ok: false, error: 'Missing required service prescription item fields' };
    if (!isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_STATUS_SET, status) || !isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_ITEM_MATCH_STATUS_SET, matchStatus)) {
        return { ok: false, error: 'Unsupported service item status or match status' };
    }
    if (category && !isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_CATEGORY_SET, category)) return { ok: false, error: 'Unsupported service item category' };
    if (confidence && !isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_ITEM_CONFIDENCE_SET, confidence)) return { ok: false, error: 'Unsupported service item confidence' };

    return {
        ok: true,
        values: {
            id: optionalPrescriptionText(body.id) ?? uuidv4(),
            patientId: parent.patientId,
            prescriptionId,
            ordinal: body.ordinal ?? 0,
            status,
            category,
            codeSystem: optionalPrescriptionText(body.codeSystem),
            serviceCode: optionalPrescriptionText(body.serviceCode),
            serviceName,
            catalogEntryId: optionalPrescriptionText(body.catalogEntryId),
            catalogDisplayName: optionalPrescriptionText(body.catalogDisplayName),
            matchStatus,
            confidence,
            evidence: optionalPrescriptionText(body.evidence),
            notes: optionalPrescriptionText(body.notes),
            scheduledAt: parsePrescriptionDate(body.scheduledAt),
            performedAt: parsePrescriptionDate(body.performedAt),
            reportReceivedAt: parsePrescriptionDate(body.reportReceivedAt),
            outcomeNote: optionalPrescriptionText(body.outcomeNote),
            version: 1,
            createdAt: new Date(),
            updatedAt: new Date(),
        },
    };
}

function normalizeServicePrescriptionItemUpdate(
    body: ServicePrescriptionItemUpdatePayload
): { ok: true; values: Partial<typeof servicePrescriptionItems.$inferInsert> } | { ok: false; error: string } {
    const updateData: Partial<typeof servicePrescriptionItems.$inferInsert> = { updatedAt: new Date() };
    const nullableTextFields = ['codeSystem', 'serviceCode', 'catalogEntryId', 'catalogDisplayName', 'evidence', 'notes', 'outcomeNote'] as const;
    for (const field of nullableTextFields) {
        if (hasOwn(body, field)) updateData[field] = optionalPrescriptionTextForUpdate(body[field]) as never;
    }

    const ordinal = body.ordinal;
    if (ordinal !== undefined) updateData.ordinal = ordinal;

    const serviceName = optionalPrescriptionTextForUpdate(body.serviceName);
    if (hasOwn(body, 'serviceName')) {
        if (!serviceName) return { ok: false, error: 'Service item name cannot be empty' };
        updateData.serviceName = serviceName;
    }

    const status = optionalPrescriptionTextForUpdate(body.status);
    if (hasOwn(body, 'status')) {
        if (!isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_STATUS_SET, status)) return { ok: false, error: 'Unsupported service item status' };
        updateData.status = status;
    }

    const category = optionalPrescriptionTextForUpdate(body.category);
    if (hasOwn(body, 'category')) {
        if (category && !isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_CATEGORY_SET, category)) return { ok: false, error: 'Unsupported service item category' };
        updateData.category = category;
    }

    const matchStatus = optionalPrescriptionTextForUpdate(body.matchStatus);
    if (hasOwn(body, 'matchStatus')) {
        if (!isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_ITEM_MATCH_STATUS_SET, matchStatus)) return { ok: false, error: 'Unsupported service item match status' };
        updateData.matchStatus = matchStatus;
    }

    const confidence = optionalPrescriptionTextForUpdate(body.confidence);
    if (hasOwn(body, 'confidence')) {
        if (confidence && !isAllowedPrescriptionValue(SERVICE_PRESCRIPTION_ITEM_CONFIDENCE_SET, confidence)) return { ok: false, error: 'Unsupported service item confidence' };
        updateData.confidence = confidence;
    }

    const scheduledAt = parseOptionalPrescriptionDate(body.scheduledAt);
    if (scheduledAt instanceof Date || scheduledAt === null) updateData.scheduledAt = scheduledAt;
    const performedAt = parseOptionalPrescriptionDate(body.performedAt);
    if (performedAt instanceof Date || performedAt === null) updateData.performedAt = performedAt;
    const reportReceivedAt = parseOptionalPrescriptionDate(body.reportReceivedAt);
    if (reportReceivedAt instanceof Date || reportReceivedAt === null) updateData.reportReceivedAt = reportReceivedAt;

    return { ok: true, values: updateData };
}

function selectServicePrescriptionConflictSnapshot(tx: Parameters<Parameters<typeof dbServer.transaction>[0]>[0], id: string) {
    return tx.select({
        id: servicePrescriptions.id,
        patientId: servicePrescriptions.patientId,
        version: servicePrescriptions.version,
        updatedAt: servicePrescriptions.updatedAt,
    }).from(servicePrescriptions).where(eq(servicePrescriptions.id, id)).get() ?? null;
}

function selectServicePrescriptionItemConflictSnapshot(tx: Parameters<Parameters<typeof dbServer.transaction>[0]>[0], id: string) {
    return tx.select({
        id: servicePrescriptionItems.id,
        patientId: servicePrescriptionItems.patientId,
        version: servicePrescriptionItems.version,
        updatedAt: servicePrescriptionItems.updatedAt,
    }).from(servicePrescriptionItems).where(eq(servicePrescriptionItems.id, id)).get() ?? null;
}

/* audit actor and surface come from the admitted context. */
function serviceAuditInput(
    context: HostContext | NetworkWriteContext,
    surface: 'host' | 'network',
    eventType: AuditEventType,
    subjectType: 'service_prescription' | 'service_prescription_item',
    subjectRef: string,
    metadata?: AuditRedactedMetadata | null,
) {
    const actor = auditContextFromSession(context.session);
    const provenance = surface === 'host' && (context as HostContext).agentProvenance;
    const flags = surface === 'network'
        ? [...(metadata?.flags ?? []), 'auth:paired-client', `paired-client:${(context as NetworkWriteContext).pairedClient.clientId}`, 'scope:ambulatory']
        : [];
    return {
        eventType, outcome: 'success' as const,
        ...(actor.archiveGeneration !== undefined && { archiveGeneration: actor.archiveGeneration }),
        actorType: surface === 'network' ? 'user' as const : actor.actorType,
        actorRef: surface === 'network' ? context.session.userId : actor.actorRef,
        subjectType, subjectRef,
        sourceSurface: surface === 'network' ? 'native' as const : provenance ? 'agent' as const : actor.sourceSurface,
        ...(provenance && { agentProvenance: provenance }),
        requestId: requestIdFromRequest(context.request),
        redactedMetadata: surface === 'network'
            ? { ...(metadata ?? {}), flags }
            : withAuditContextMetadata(actor, metadata),
    };
}

export async function listServicePrescriptions(patientId: string | null) {
    return dbServer.select().from(servicePrescriptions)
        .where(and(ofActivePatient(servicePrescriptions.patientId), patientId ? eq(servicePrescriptions.patientId, patientId) : undefined))
        .orderBy(desc(servicePrescriptions.prescribedAt));
}

export async function listServicePrescriptionItems(input: { patientId?: string | null; prescriptionId?: string | null }) {
    const owner = input.prescriptionId ? eq(servicePrescriptionItems.prescriptionId, input.prescriptionId)
        : input.patientId ? eq(servicePrescriptionItems.patientId, input.patientId) : undefined;
    return dbServer.select().from(servicePrescriptionItems)
        .where(and(ofActivePatient(servicePrescriptionItems.patientId), owner))
        .orderBy(asc(servicePrescriptionItems.prescriptionId), asc(servicePrescriptionItems.ordinal));
}

export async function listHostServicePrescriptionItems(input: { patientId?: string | null; prescriptionId?: string | null }) {
    const items = await listServicePrescriptionItems(input);
    return input.patientId ? items.map(item => ({ ...item, reportDocumentIds: reportDocuments(dbServer, item) })) : items;
}

export async function listNetworkScopedServicePrescriptions(patientId: string, scopeAmbulatoryId: string) {
    const rows = await dbServer.select({ item: servicePrescriptions })
        .from(servicePrescriptions)
        .innerJoin(patientsToAmbulatories, eq(servicePrescriptions.patientId, patientsToAmbulatories.patientId))
        .where(and(eq(servicePrescriptions.patientId, patientId), eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId), ofActivePatient(servicePrescriptions.patientId)))
        .orderBy(desc(servicePrescriptions.prescribedAt));
    return rows.map((row) => row.item);
}

export async function listNetworkScopedServicePrescriptionItems(input: {
    patientId?: string | null;
    prescriptionId?: string | null;
    scopeAmbulatoryId: string;
}): Promise<Array<typeof servicePrescriptionItems.$inferSelect> | { status: 400 | 404; value: Record<string, unknown> }> {
    if (!input.patientId && !input.prescriptionId) return { status: 400, value: { error: 'patientId or prescriptionId is required' } };

    if (input.prescriptionId) {
        const parent = await dbServer.select({ id: servicePrescriptions.id, patientId: servicePrescriptions.patientId })
            .from(servicePrescriptions)
            .innerJoin(patientsToAmbulatories, eq(servicePrescriptions.patientId, patientsToAmbulatories.patientId))
            .where(and(eq(servicePrescriptions.id, input.prescriptionId), eq(patientsToAmbulatories.ambulatoryId, input.scopeAmbulatoryId), ofActivePatient(servicePrescriptions.patientId)))
            .get();
        if (!parent) return { status: 404, value: { error: 'Not found' } };
        return listServicePrescriptionItems({ prescriptionId: input.prescriptionId });
    }

    const scoped = await dbServer.select({ patientId: patientsToAmbulatories.patientId })
        .from(patientsToAmbulatories)
        .where(and(eq(patientsToAmbulatories.patientId, input.patientId ?? ''), eq(patientsToAmbulatories.ambulatoryId, input.scopeAmbulatoryId), ofActivePatient(patientsToAmbulatories.patientId)))
        .get();
    if (!scoped) return { status: 404, value: { error: 'Not found' } };
    return listServicePrescriptionItems({ patientId: input.patientId });
}

export async function createHostServicePrescription(context: HostContext, rawBody: Record<string, unknown>): Promise<MutationResponse> {
    return dbServer.transaction((tx) => createHostServicePrescriptionInTransaction(tx, context, rawBody), { behavior: 'immediate' });
}

export function createHostServicePrescriptionInTransaction(tx: ServicePrescriptionWriteTx, context: HostContext, rawBody: Record<string, unknown>): MutationResponse {
    const refused = rejectLockedFieldWrite('service_prescriptions', rawBody);
    if (refused) return refused;
    const parsed = servicePrescriptionCreateSchema.safeParse(rawBody);
    if (!parsed.success) return badRequest('Payload non valido');
    const normalized = normalizeServicePrescriptionCreate(parsed.data);
    if (!normalized.ok) return badRequest(normalized.error);
    if (!activeParentExists(tx, normalized.values.patientId)) return { status: 404, value: { error: 'Not found' } };
    if (tx.select({ id: servicePrescriptions.id }).from(servicePrescriptions)
        .where(eq(servicePrescriptions.id, normalized.values.id)).get()) {
        return { status: 409, value: { error: 'Prescription ID already exists' } };
    }
    const inserted = tx.insert(servicePrescriptions).values(normalized.values).run();
    if (inserted.changes !== 1) throw new Error('Service prescription create did not write exactly one row');
    writeAuditEventInTransaction(tx, serviceAuditInput(context, 'host', 'service.prescription.created', 'service_prescription', normalized.values.id, {
        changedFields: listChangedFields(rawBody, ['id']),
        flags: [`source:${normalized.values.source}`, `status:${normalized.values.status}`, `category:${normalized.values.category}`],
        resourceVersion: 1,
    }));
    return { status: 201, value: { id: normalized.values.id, version: 1 } };
}

export async function updateHostServicePrescription(context: HostContext & { id: string }, rawBody: Record<string, unknown>): Promise<MutationResponse> {
    const parsed = servicePrescriptionUpdateSchema.safeParse(rawBody);
    if (!parsed.success) return badRequest('Payload non valido');
    return updateServicePrescription(context, parsed.data, 'host');
}

const CASCADE_DATE_FIELDS = ['scheduledAt', 'performedAt', 'reportReceivedAt'] as const;

type ServicePrescriptionWriteTx = Parameters<Parameters<typeof dbServer.transaction>[0]>[0];
type ServicePrescriptionItemRow = typeof servicePrescriptionItems.$inferSelect;

const waitingStates = ['prescribed', 'booked', 'performed'] as const;

const REPORT_DATE = 'report-date-from:', REPORT_DATE_ASKED = 'report-date-asked:';
const seconds = (date: Date | null | undefined) => date && Math.floor(date.getTime() / 1000);
const readFlag = (flags: readonly string[], name: string) => flags.find(flag => flag.startsWith(name))?.slice(name.length);

function receiptFlags({ status, reportReceivedAt }: ServicePrescriptionItemRow, next: string | undefined) {
    return next === 'report_received' && waitingStates.some(state => state === status)
        ? [`report-from:${status}`, `${REPORT_DATE}${seconds(reportReceivedAt)}`] : [];
}

function itemsWithResults(tx: ServicePrescriptionWriteTx, patientId: string, ids: string[]) {
    const linked = tx.selectDistinct({ id: observations.servicePrescriptionItemId }).from(observations)
        .where(and(eq(observations.patientId, patientId), isNull(observations.deletedAt), inArray(observations.servicePrescriptionItemId, ids))).all();
    return new Set(linked.map(row => row.id));
}

function prescriptionResult(tx: ServicePrescriptionWriteTx, id: string, fallback: Date | null, current?: string, countLinked = true) {
    const i = servicePrescriptionItems;
    const rows = tx.select({ status: i.status, date: i.reportReceivedAt, linked: observations.id })
        .from(i).leftJoin(observations, and(eq(observations.servicePrescriptionItemId, i.id),
            eq(observations.patientId, i.patientId), isNull(observations.deletedAt)))
        .where(eq(i.prescriptionId, id)).orderBy(desc(i.reportReceivedAt)).all();
    if (!rows.length) return;
    const active = rows.filter(row => row.status !== 'cancelled');
    if (!active.length) return { status: 'cancelled', reportReceivedAt: null };
    const pending = active.filter(row => row.status !== 'report_received' && !(countLinked && row.linked));
    if (pending.length) {
        const earliest = waitingStates.find(state => pending.some(row => row.status === state));
        return { status: waitingStates.find(state => state === current) ?? earliest ?? 'prescribed', reportReceivedAt: null };
    }
    return { status: 'report_received', reportReceivedAt: active[0]?.date ?? fallback };
}

function reconcilePrescription(tx: ServicePrescriptionWriteTx, context: HostContext | NetworkWriteContext, surface: 'host' | 'network',
    parent: typeof servicePrescriptions.$inferSelect, reopening: boolean, countLinked: boolean, fallback: Date | null) {
    const result = prescriptionResult(tx, parent.id, fallback, reopening ? undefined : parent.status, countLinked);
    if (!result || (parent.status === result.status && parent.reportReceivedAt?.getTime() === result.reportReceivedAt?.getTime())) return;
    const version = parent.version + 1;
    const updated = tx.update(servicePrescriptions).set({ ...result, updatedAt: new Date(), version })
        .where(and(eq(servicePrescriptions.id, parent.id), eq(servicePrescriptions.version, parent.version))).run();
    if (updated.changes !== 1) throw new Error('Prescription reconciliation failed');
    writeAuditEventInTransaction(tx, serviceAuditInput(context, surface, 'service.prescription.updated', 'service_prescription', parent.id,
        { changedFields: Object.keys(result), resourceVersion: version, reasonCode: 'item_status' }));
}

type ReviewedPrescriptionItems = ReadonlyArray<{ id: string; version: number }>;

function matchPrescriptionItems(
    tx: ServicePrescriptionWriteTx,
    prescriptionId: string,
    listed: ReviewedPrescriptionItems,
): { ok: true; children: ServicePrescriptionItemRow[] } | { ok: false; response: MutationResponse } {
    const listedVersions = new Map(listed.map((item) => [item.id, item.version]));
    const children = tx.select().from(servicePrescriptionItems).where(eq(servicePrescriptionItems.prescriptionId, prescriptionId)).all();
    if (listedVersions.size !== listed.length || listedVersions.size !== children.length
        || children.some((child) => !listedVersions.has(child.id))) {
        return { ok: false, response: { status: 409, value: { error: 'Service prescription items changed', code: 'service_prescription_items_changed' } } };
    }
    for (const child of children) {
        const listedVersion = listedVersions.get(child.id) as number;
        if (child.version !== listedVersion) {
            return { ok: false, response: { status: 409, value: buildPrescriptionVersionConflictPayload('service_prescription_item', listedVersion, child.id, selectServicePrescriptionItemConflictSnapshot(tx, child.id)) } };
        }
    }
    return { ok: true, children };
}

const IMPLICIT_CASCADE_REASON = 'status_cascade_without_items';

/* Scrive le voci pianificate, ciascuna con il suo audit, nella transazione della prescrizione. */
function applyServicePrescriptionItemCascade(
    tx: ServicePrescriptionWriteTx,
    context: HostContext | NetworkWriteContext,
    surface: 'host' | 'network',
    moves: ServicePrescriptionItemRow[],
    parentValues: Partial<typeof servicePrescriptions.$inferInsert>,
    reasonCode = '',
): void {
    for (const child of moves) {
        const values: Partial<typeof servicePrescriptionItems.$inferInsert> = { status: parentValues.status, updatedAt: parentValues.updatedAt };
        const changedFields = ['status'];
        for (const field of CASCADE_DATE_FIELDS) {
            const parentValue = parentValues[field];
            const clearReceipt = field === 'reportReceivedAt' && parentValue === null && child.status === 'report_received';
            if (parentValue === undefined || (child[field] && !clearReceipt)) continue;
            values[field] = clearReceipt ? possibleReceipts(tx, child)[0]?.date ?? null : parentValue;
            changedFields.push(field);
        }
        const moved = tx.update(servicePrescriptionItems).set({ ...values, version: child.version + 1 })
            .where(and(eq(servicePrescriptionItems.id, child.id), eq(servicePrescriptionItems.version, child.version))).run();
        if (moved.changes !== 1) throw new Error('Service prescription item cascade did not write exactly one row');
        const asked = parentValues.reportReceivedAt ? [`${REPORT_DATE_ASKED}${seconds(parentValues.reportReceivedAt)}`] : [];
        writeAuditEventInTransaction(tx, serviceAuditInput(context, surface, 'service.prescription_item.updated', 'service_prescription_item', child.id, {
            changedFields, flags: [...receiptFlags(child, values.status), ...asked], resourceVersion: child.version + 1, reasonCode,
        }));
    }
}

async function updateServicePrescription(
    context: (HostContext | NetworkWriteContext) & { id: string },
    body: ServicePrescriptionUpdatePayload,
    surface: 'host' | 'network'
): Promise<MutationResponse> {
    const expectedVersion = parsePrescriptionExpectedVersion(body.version);
    if (expectedVersion === null) return badRequest('Version is required');
    const unread = rejectUnreadFieldWrite('service_prescriptions', body, context.request, context.id);
    if (unread) return unread;
    const normalized = normalizeServicePrescriptionUpdate(body);
    if (!normalized.ok) return badRequest(normalized.error);
    const authorizeCommit = surface === 'network' ? await prepareNetworkPatientCommitGuard(context as NetworkWriteContext, NETWORK_SERVICE_PRESCRIPTION_WRITE_CAPABILITY) : null;
    return dbServer.transaction((tx): MutationResponse => {
        const denial = authorizeCommit?.(tx);
        if (denial) return denial;
        const existing = tx.select().from(servicePrescriptions).where(eq(servicePrescriptions.id, context.id)).get();
        if (!existing) return { status: 404, value: { error: surface === 'host' ? 'Service prescription not found' : 'Not found' } };
        if (!activeParentExists(tx, existing.patientId) || (surface === 'network' && !patientIsInScope(tx, existing.patientId, (context as NetworkWriteContext).scopeAmbulatoryId))) return { status: 404, value: { error: 'Not found' } };
        if (existing.version !== expectedVersion) return { status: 409, value: buildPrescriptionVersionConflictPayload('service_prescription', expectedVersion, context.id, selectServicePrescriptionConflictSnapshot(tx, context.id)) };
        const nextStatus = normalized.values.status;
        if (nextStatus !== undefined && !isServicePrescriptionTransitionAllowed(existing.status, nextStatus)) {
            return statusTransitionDenial('service_prescription', existing.status, nextStatus);
        }
        if (existing.status === 'report_received' && nextStatus === 'performed') normalized.values.reportReceivedAt = null;
        if (body.items && nextStatus === undefined) return badRequest('Items cascade requires a status');
        const cascade = body.items === undefined ? null : matchPrescriptionItems(tx, existing.id, body.items);
        if (cascade && !cascade.ok) return cascade.response;
        let retainedIds: string[] | undefined;
        const closing = nextStatus !== existing.status && (nextStatus === 'report_received' || nextStatus === 'cancelled');
        if (nextStatus !== undefined && nextStatus !== existing.status) {
            const children = cascade?.children ?? tx.select().from(servicePrescriptionItems)
                .where(eq(servicePrescriptionItems.prescriptionId, existing.id)).all();
            const linked = nextStatus === 'cancelled' ? itemsWithResults(tx, existing.patientId, children.map(child => child.id)) : new Set();
            const moves = children.filter(child => closing
                ? !linked.has(child.id) && child.status !== nextStatus && isServicePrescriptionTransitionAllowed(child.status, nextStatus)
                : child.status === existing.status);
            if (moves.some(child => pastsOf(possibleReceipts(tx, child)).size > 1)) return reopenUncertain;
            if (nextStatus === 'cancelled' && surface === 'host') retainedIds = children.filter(child => child.status !== 'cancelled' && !moves.includes(child)).map(child => child.id);
            applyServicePrescriptionItemCascade(tx, context, surface, moves, normalized.values, cascade ? undefined : IMPLICIT_CASCADE_REASON);
        }
        if (closing) {
            const result = prescriptionResult(tx, existing.id, normalized.values.reportReceivedAt ?? existing.reportReceivedAt);
            if (nextStatus === 'report_received' && result?.status === 'cancelled') {
                return { status: 409, value: { error: 'Tutte le voci della ricetta sono annullate.', code: 'all_items_cancelled' } };
            }
            Object.assign(normalized.values, result);
        }
        const updated = tx.update(servicePrescriptions).set({ ...normalized.values, version: expectedVersion + 1 })
            .where(and(eq(servicePrescriptions.id, context.id), eq(servicePrescriptions.version, expectedVersion))).run();
        if (updated.changes !== 1) throw new Error('Service prescription update did not write exactly one row');
        writeAuditEventInTransaction(tx, serviceAuditInput(context, surface, 'service.prescription.updated', 'service_prescription', context.id, {
            changedFields: listChangedFields(normalized.values, ['updatedAt']), resourceVersion: expectedVersion + 1,
        }));
        return { status: 200, value: { success: true, ...(retainedIds && { retained: retainedIds.length, retainedIds }) } };
    }, { behavior: 'immediate' });
}

function detachPrescriptionObservations(
    tx: ServicePrescriptionWriteTx, context: HostContext, patientId: string, linkedToItems: SQL,
): void {
    const linked = tx.select({ id: observations.id, version: observations.version, patientId: observations.patientId })
        .from(observations).where(linkedToItems).all();
    const actor = auditContextFromSession(context.session);
    const audit = {
        actorType: actor.actorType,
        actorRef: actor.actorRef,
        archiveGeneration: actor.archiveGeneration,
        sourceSurface: context.agentProvenance ? 'agent' as const : actor.sourceSurface,
        agentProvenance: context.agentProvenance,
        requestId: requestIdFromRequest(context.request),
        flags: [`auth:${actor.authContext}`],
    };
    for (const row of linked) {
        if (row.patientId !== patientId) throw new Error('Observation and prescription patient do not match');
        const updated = updateObservationOperationInTransaction(tx, {
            mode: 'web', observationId: row.id, expectedVersion: row.version,
            values: { servicePrescriptionItemId: null, updatedAt: new Date() }, changedFields: ['servicePrescriptionItemId'],
            audit,
        });
        if (updated.status !== 200) throw new Error('Linked observation could not be updated');
    }
}

export async function deleteHostServicePrescription(context: HostContext & { id: string }, expectedVersion: number, listed: ReviewedPrescriptionItems = []): Promise<MutationResponse> {
    return dbServer.transaction((tx): MutationResponse => {
        const existing = selectServicePrescriptionConflictSnapshot(tx, context.id);
        if (!existing) return { status: 404, value: { error: 'Service prescription not found' } };
        if (!activeParentExists(tx, existing.patientId)) return { status: 404, value: { error: 'Not found' } };
        if (existing.version !== expectedVersion) return { status: 409, value: buildPrescriptionVersionConflictPayload('service_prescription', expectedVersion, context.id, existing) };
        const reviewed = matchPrescriptionItems(tx, context.id, listed);
        if (!reviewed.ok) return reviewed.response;
        if (reviewed.children.some(child => child.patientId !== existing.patientId)) throw new Error('Item and prescription patient do not match');
        const childCount = reviewed.children.length;
        const itemIds = tx.select({ id: servicePrescriptionItems.id }).from(servicePrescriptionItems)
            .where(eq(servicePrescriptionItems.prescriptionId, context.id));
        detachPrescriptionObservations(tx, context, existing.patientId, inArray(observations.servicePrescriptionItemId, itemIds));
        const children = tx.delete(servicePrescriptionItems).where(eq(servicePrescriptionItems.prescriptionId, context.id)).run();
        if (children.changes !== childCount) throw new Error('Service prescription cascade did not remove every item');
        const deleted = tx.delete(servicePrescriptions).where(and(eq(servicePrescriptions.id, context.id), eq(servicePrescriptions.version, expectedVersion))).run();
        if (deleted.changes !== 1) throw new Error('Service prescription delete did not remove exactly one row');
        writeAuditEventInTransaction(tx, serviceAuditInput(context, 'host', 'service.prescription.deleted', 'service_prescription', context.id,
            { resourceVersion: expectedVersion }));
        return { status: 200, value: { success: true } };
    }, { behavior: 'immediate' });
}

export async function createHostServicePrescriptionItem(context: HostContext, rawBody: Record<string, unknown>): Promise<MutationResponse> {
    return dbServer.transaction(tx => createHostServicePrescriptionItemInTransaction(tx, context, rawBody), { behavior: 'immediate' });
}

export function createHostServicePrescriptionItemInTransaction(tx: ServicePrescriptionWriteTx, context: HostContext, rawBody: Record<string, unknown>): MutationResponse {
    const refused = rejectLockedFieldWrite('service_prescription_items', rawBody);
    if (refused) return refused;
    const parsed = servicePrescriptionItemCreateSchema.safeParse(rawBody);
    if (!parsed.success) return badRequest('Payload non valido');
    return createServicePrescriptionItemInTransaction(tx, context, parsed.data, 'host', null);
}

export type ServicePrescriptionSetReceipt = {
    entries: Array<{ prescriptionId: string; itemIds: string[] }>;
    replayed: boolean;
};

type MutationRefusal = Extract<MutationResponse, { status: 400 | 401 | 403 | 404 | 409 | 422 }>;

export type ServicePrescriptionSetResponse =
    | { status: 200 | 201; value: ServicePrescriptionSetReceipt }
    | MutationRefusal;

type ServicePrescriptionSetEntry = {
    prescriptionId: string;
    itemIds: string[];
    patientId: string;
    prescription: Record<string, unknown>;
    items: Record<string, unknown>[];
};

class ServicePrescriptionSetRefused extends Error {
    constructor(readonly response: MutationRefusal) { super('SERVICE_PRESCRIPTION_SET_REFUSED'); }
}

function refusedUnlessCreated(result: MutationResponse): void {
    if (result.status !== 201) throw new ServicePrescriptionSetRefused(result as MutationRefusal);
}

function readServicePrescriptionSetEntries(rawBody: Record<string, unknown>): ServicePrescriptionSetEntry[] | null {
    const parsed = servicePrescriptionSetCreateSchema.safeParse(rawBody);
    if (!parsed.success) return null;
    const entries = parsed.data.entries.map(({ prescription, ...entry }): ServicePrescriptionSetEntry => {
        const items = 'item' in entry ? [entry.item] : entry.items;
        return { prescriptionId: optionalPrescriptionText(prescription.id) ?? '', itemIds: items.map(item => optionalPrescriptionText(item.id) ?? ''),
            patientId: optionalPrescriptionText(prescription.patientId) ?? '', prescription, items };
    });
    const ids = entries.flatMap(entry => [entry.prescriptionId, ...entry.itemIds]);
    const patientId = entries[0]?.patientId;
    const coherent = entries.every(entry => entry.prescriptionId && entry.patientId === patientId
        && entry.items.every((item, index) => entry.itemIds[index] && optionalPrescriptionText(item.prescriptionId) === entry.prescriptionId
            && (item.patientId === undefined || item.patientId === entry.patientId)));
    const withinLimit = ids.length - entries.length <= SERVICE_PRESCRIPTION_SET_MAX_ENTRIES;
    return coherent && withinLimit && patientId && new Set(ids).size === ids.length ? entries : null;
}

function storedAsSent(row: Record<string, unknown> | undefined, normalized: { ok: true; values: Record<string, unknown> } | { ok: false } | null): boolean {
    return Boolean(row && normalized?.ok && samePrescriptionCreate(row, normalized.values));
}

function servicePrescriptionSetState(tx: ServicePrescriptionWriteTx, entries: ServicePrescriptionSetEntry[]): 'absent' | 'committed' | 'conflict' {
    const prescriptionIds = entries.map(entry => entry.prescriptionId);
    const itemIds = entries.flatMap(entry => entry.itemIds);
    const parents = tx.select().from(servicePrescriptions).where(inArray(servicePrescriptions.id, prescriptionIds)).all();
    const items = tx.select().from(servicePrescriptionItems)
        .where(or(inArray(servicePrescriptionItems.id, itemIds), inArray(servicePrescriptionItems.prescriptionId, prescriptionIds))).all();
    if (parents.length === 0 && items.length === 0) return 'absent';
    const committed = parents.length === entries.length && items.length === itemIds.length && entries.every(entry => {
        const parent = servicePrescriptionCreateSchema.safeParse(entry.prescription);
        return storedAsSent(parents.find(row => row.id === entry.prescriptionId), parent.success ? normalizeServicePrescriptionCreate(parent.data) : null)
            && entry.items.every((item, index) => {
                const child = servicePrescriptionItemCreateSchema.safeParse(item);
                return storedAsSent(items.find(row => row.id === entry.itemIds[index]),
                    child.success ? normalizeServicePrescriptionItemCreate(child.data, { patientId: entry.patientId }) : null);
            });
    });
    return committed ? 'committed' : 'conflict';
}

/** Creates every prescription of one gesture with all its items in one transaction; resending the same ids returns the receipt. */
export async function createHostServicePrescriptionSet(context: HostContext, rawBody: Record<string, unknown>): Promise<ServicePrescriptionSetResponse> {
    const entries = readServicePrescriptionSetEntries(rawBody);
    if (!entries) return badRequest('Payload non valido') as MutationRefusal;
    for (const entry of entries) {
        const refused = rejectLockedFieldWrite('service_prescriptions', entry.prescription)
            ?? entry.items.map(item => rejectLockedFieldWrite('service_prescription_items', item)).find(Boolean);
        if (refused) return refused;
    }
    const receipt = entries.map(({ prescriptionId, itemIds }) => ({ prescriptionId, itemIds }));
    try {
        return dbServer.transaction((tx): ServicePrescriptionSetResponse => {
            const state = servicePrescriptionSetState(tx, entries);
            if (state === 'committed') return { status: 200, value: { entries: receipt, replayed: true } };
            if (state === 'conflict') return { status: 409, value: { error: 'Prescription ID already exists' } };
            for (const entry of entries) {
                refusedUnlessCreated(createHostServicePrescriptionInTransaction(tx, context, entry.prescription));
                entry.items.forEach(item => refusedUnlessCreated(createHostServicePrescriptionItemInTransaction(tx, context, item)));
            }
            return { status: 201, value: { entries: receipt, replayed: false } };
        }, { behavior: 'immediate' });
    } catch (error) {
        if (error instanceof ServicePrescriptionSetRefused) return error.response;
        throw error;
    }
}

async function createServicePrescriptionItem(context: HostContext | NetworkWriteContext, body: ServicePrescriptionItemCreatePayload, surface: 'host' | 'network'): Promise<MutationResponse> {
    const authorizeCommit = surface === 'network' ? await prepareNetworkPatientCommitGuard(context as NetworkWriteContext, NETWORK_SERVICE_PRESCRIPTION_WRITE_CAPABILITY) : null;
    return dbServer.transaction(tx => createServicePrescriptionItemInTransaction(tx, context, body, surface, authorizeCommit), { behavior: 'immediate' });
}

function createServicePrescriptionItemInTransaction(tx: ServicePrescriptionWriteTx, context: HostContext | NetworkWriteContext,
    body: ServicePrescriptionItemCreatePayload, surface: 'host' | 'network', authorizeCommit: NetworkPatientCommitGuard | null): MutationResponse {
    const prescriptionId = optionalPrescriptionText(body.prescriptionId);
    if (!prescriptionId) return badRequest('Missing required service prescription item fields');
    const denial = authorizeCommit?.(tx);
    if (denial) return denial;
    const parent = tx.select({ id: servicePrescriptions.id, patientId: servicePrescriptions.patientId }).from(servicePrescriptions).where(eq(servicePrescriptions.id, prescriptionId)).get();
    if (!parent) return { status: 404, value: { error: surface === 'host' ? 'Service prescription not found' : 'Not found' } };
    if (!activeParentExists(tx, parent.patientId) || (surface === 'network' && !patientIsInScope(tx, parent.patientId, (context as NetworkWriteContext).scopeAmbulatoryId))) return { status: 404, value: { error: 'Not found' } };
    const normalized = normalizeServicePrescriptionItemCreate(body, parent);
    if (!normalized.ok) return badRequest(normalized.error);
    if (tx.select({ id: servicePrescriptionItems.id }).from(servicePrescriptionItems)
        .where(eq(servicePrescriptionItems.id, normalized.values.id)).get()) {
        return { status: 409, value: { error: 'Prescription ID already exists' } };
    }
    const inserted = tx.insert(servicePrescriptionItems).values(normalized.values).run();
    if (inserted.changes !== 1) throw new Error('Service prescription item create did not write exactly one row');
    writeAuditEventInTransaction(tx, serviceAuditInput(context, surface, 'service.prescription_item.created', 'service_prescription_item', normalized.values.id, {
        changedFields: listChangedFields(body as Record<string, unknown>, ['id']), resourceVersion: 1,
    }));
    return { status: 201, value: { id: normalized.values.id, version: 1 } };
}

const reportCommand = z.strictObject({ version: z.int().positive(), patientId: z.string().min(1), reportAction: z.enum(['receive', 'reopen']),
    attachmentId: z.string().regex(/^[\w.:-]{1,64}$/u).optional(), expected: attachmentExpectedSchema.optional(),
    reopenAs: z.strictObject({ status: z.enum(waitingStates), reportReceivedAt: z.iso.datetime().nullable() }).optional(),
}).refine(({ reportAction, attachmentId, expected, reopenAs }) => (reportAction === 'receive' && attachmentId !== undefined) === (expected !== undefined)
    && (reopenAs === undefined || (reportAction === 'reopen' && attachmentId === undefined)));
const reportChanged = { status: 409, value: { error: 'Questa attesa è cambiata. Rileggi la prescrizione.', code: 'report_changed' } } as const;
const reportDocumentChanged = { status: 409, value: { error: 'Il documento è cambiato, non ha l’originale o ha un identificativo non valido. Rileggilo prima di chiudere l’attesa.', code: 'report_document_changed' } } as const;
const reopenUncertain = { status: 409, value: { error: 'Dopo un ripristino non è certo com’era questa prestazione prima del referto. Riaprila in Prestazioni, nella scheda sul Mac.', code: 'report_reopen_uncertain' } } as const;
const REPORT_DOCUMENT = 'report-document:';

export async function updateHostServicePrescriptionItem(context: HostContext & { id: string }, rawBody: Record<string, unknown>): Promise<MutationResponse> {
    const schema = hasOwn(rawBody, 'reportAction') ? reportCommand : servicePrescriptionItemUpdateSchema;
    const parsed = schema.safeParse(rawBody);
    if (!parsed.success) return badRequest('Payload non valido');
    return updateServicePrescriptionItem(context, parsed.data, 'host', null);
}

export class ReportWaitRefused extends Error {
    constructor(readonly response: MutationResponse) { super(); }
}

export function settleReportWaits(tx: ServicePrescriptionWriteTx, context: HostContext, reportAction: 'receive' | 'reopen',
    document: { id: string; patientId: string; expected?: unknown }, waits: readonly { id: string; version: number }[]): void {
    for (const { id, version } of waits) {
        const command = reportCommand.safeParse({ version, patientId: document.patientId, reportAction, attachmentId: document.id, expected: document.expected });
        const result = command.success ? updateServicePrescriptionItemInTransaction(tx, { ...context, id }, command.data, 'host', null) : reportDocumentChanged;
        if (result.status !== 200) throw new ReportWaitRefused(result === reportDocumentChanged ? result : reportChanged);
    }
    if (reportAction === 'reopen' && reportWaitsClosedBy(tx, document).length) throw new ReportWaitRefused(reportChanged);
}

export function reportWaitsClosedBy(tx: ServicePrescriptionWriteTx, document: { id: string; patientId: string }) {
    return tx.select().from(servicePrescriptionItems)
        .where(and(eq(servicePrescriptionItems.patientId, document.patientId), eq(servicePrescriptionItems.status, 'report_received'))).all()
        .filter(item => reportDocuments(tx, item).includes(document.id));
}

const ITEM_ECHO_FIELDS = new Set(['version', 'status', ...CASCADE_DATE_FIELDS]);

function lastItemEvent(tx: ServicePrescriptionWriteTx, id: string) {
    return tx.select({ type: auditEvents.eventType, actor: auditEvents.actorRef, source: auditEvents.sourceSurface,
        metadata: auditEvents.redactedMetadata }).from(auditEvents)
        .where(and(eq(auditEvents.subjectType, 'service_prescription_item'), eq(auditEvents.subjectRef, id)))
        .orderBy(desc(sql`rowid`)).limit(1).get();
}

type Receipt = { previous: string; date: Date | null; version: number; inherited: boolean; document?: string | undefined };

function possibleReceipts(tx: Pick<ServicePrescriptionWriteTx, 'select'>, item: ServicePrescriptionItemRow, upTo = item.version): Receipt[] {
    if (item.status !== 'report_received') return [];
    const events = tx.select({ metadata: auditEvents.redactedMetadata, at: auditEvents.occurredAt }).from(auditEvents).where(and(
        eq(auditEvents.subjectType, 'service_prescription_item'), eq(auditEvents.subjectRef, item.id),
        eq(auditEvents.eventType, 'service.prescription_item.updated'), eq(auditEvents.outcome, 'success'),
    )).orderBy(sql`rowid`).all().map(({ metadata, at }) => {
        const { resourceVersion: version = 0, flags = [], changedFields = [], reasonCode } = parseRedactedMetadata(metadata) ?? {};
        const previous = waitingStates.find(value => flags.includes(`report-from:${value}`)), inherited = flags.includes('report-date:inherited');
        const added = inherited || (changedFields.includes('reportReceivedAt') && (reasonCode || Math.abs(at.getTime() - Number(item.reportReceivedAt)) < 60_000));
        const recorded = readFlag(flags, REPORT_DATE), before = recorded ?? (added ? 'null' : `${seconds(item.reportReceivedAt)}`), date = before === 'null' ? null : new Date(Number(before) * 1000);
        return { version, recorded, moved: changedFields.includes('status'), closing: previous && { previous, date, version, inherited, document: readFlag(flags, REPORT_DOCUMENT) } };
    }).sort((a, b) => b.version - a.version);
    const past = events.filter(({ version }) => version <= upTo);
    const guess = { previous: item.performedAt ? 'performed' : item.scheduledAt ? 'booked' : 'prescribed', date: null, version: 0, inherited: false };
    if (events.every(({ version }, index) => version <= item.version && version !== events[index + 1]?.version)) return [past.find(({ closing }) => closing)?.closing ?? guess];
    const written = past.flatMap(({ recorded, closing }) => recorded && closing || []);
    if (written.length && new Set(past.map(({ version }) => version)).size >= upTo - 1 && past.every(({ recorded, moved }) => recorded || !moved)) return written;
    return [...written, ...waitingStates.flatMap(previous => [null, item.reportReceivedAt].map(date => ({ ...guess, previous, date })))];
}

const pastsOf = (receipts: readonly Receipt[]) => Map.groupBy(receipts, ({ previous, date }) => `${previous} ${seconds(date)}`);

const reportDocuments = (tx: Pick<ServicePrescriptionWriteTx, 'select'>, item: ServicePrescriptionItemRow) =>
    [...new Set(possibleReceipts(tx, item).flatMap(({ document }) => document ?? []))];

function isAlreadyAppliedItemEcho(
    tx: ServicePrescriptionWriteTx, context: NetworkWriteContext, body: ServicePrescriptionItemUpdatePayload,
    normalized: Partial<typeof servicePrescriptionItems.$inferInsert>, existing: ServicePrescriptionItemRow, parentStatus: string,
): boolean {
    if (body.version !== existing.version - 1 || body.status !== existing.status || (existing.status !== 'cancelled' && existing.status !== parentStatus)
        || !Object.keys(body).every(key => ITEM_ECHO_FIELDS.has(key))) return false;
    const last = lastItemEvent(tx, existing.id);
    if (last?.type !== 'service.prescription_item.updated' || last.actor !== context.session.userId || last.source !== 'native') return false;
    const { reasonCode, resourceVersion, flags = [] } = parseRedactedMetadata(last.metadata) ?? {};
    return reasonCode === IMPLICIT_CASCADE_REASON && resourceVersion === existing.version && flags.includes(`paired-client:${context.pairedClient.clientId}`)
        && CASCADE_DATE_FIELDS.every(field => !hasOwn(body, field) || seconds(normalized[field]) === seconds(existing[field])
            || (field === 'reportReceivedAt' && existing.status === 'report_received' && `${seconds(normalized[field])}` === readFlag(flags, REPORT_DATE_ASKED)
                && possibleReceipts(tx, existing, existing.version - 1).every(({ date }) => `${seconds(date)}` === readFlag(flags, REPORT_DATE))));
}

function updateServicePrescriptionItem(context: (HostContext | NetworkWriteContext) & { id: string }, body: ServicePrescriptionItemUpdatePayload | z.infer<typeof reportCommand>,
    surface: 'host' | 'network', authorizeCommit: NetworkPatientCommitGuard | null): MutationResponse {
    return dbServer.transaction((tx) => updateServicePrescriptionItemInTransaction(tx, context, body, surface, authorizeCommit), { behavior: 'immediate' });
}

export function updateServicePrescriptionItemInTransaction(tx: ServicePrescriptionWriteTx, context: (HostContext | NetworkWriteContext) & { id: string },
    body: ServicePrescriptionItemUpdatePayload | z.infer<typeof reportCommand>, surface: 'host' | 'network', authorizeCommit: NetworkPatientCommitGuard | null): MutationResponse {
    const command = 'reportAction' in body ? body : undefined;
    const expectedVersion = parsePrescriptionExpectedVersion(body.version);
    if (expectedVersion === null) return badRequest('Version is required');
    const unread = rejectUnreadFieldWrite('service_prescription_items', body, context.request, context.id);
    if (unread) return unread;
    const normalized = normalizeServicePrescriptionItemUpdate(body);
    if (!normalized.ok) return badRequest(normalized.error);
    const denial = authorizeCommit?.(tx);
    if (denial) return denial;
    const existing = tx.select().from(servicePrescriptionItems).where(eq(servicePrescriptionItems.id, context.id)).get();
    if (!existing) return { status: 404, value: { error: surface === 'host' ? 'Service prescription item not found' : 'Not found' } };
    const parent = tx.select().from(servicePrescriptions).where(eq(servicePrescriptions.id, existing.prescriptionId)).get();
    if (!parent || (command && command.patientId !== existing.patientId) || parent.patientId !== existing.patientId || !activeParentExists(tx, existing.patientId) || (surface === 'network' && !patientIsInScope(tx, existing.patientId, (context as NetworkWriteContext).scopeAmbulatoryId))) return { status: 404, value: { error: 'Not found' } };
    if (existing.version !== expectedVersion) {
        if (surface === 'network' && isAlreadyAppliedItemEcho(tx, context as NetworkWriteContext, body, normalized.values, existing, parent.status)) return { status: 200, value: { success: true } };
        return { status: 409, value: buildPrescriptionVersionConflictPayload('service_prescription_item', expectedVersion, context.id, selectServicePrescriptionItemConflictSnapshot(tx, context.id)) };
    }
    const values = normalized.values;
    if (!command && values.status !== undefined && !isServicePrescriptionTransitionAllowed(existing.status, values.status)) {
        return statusTransitionDenial('service_prescription_item', existing.status, values.status);
    }
    const receipts = possibleReceipts(tx, existing);
    let fallback = parent.reportReceivedAt, inherited = false;
    if (command?.reportAction === 'reopen' || (receipts.length && waitingStates.some(state => state === values.status))) {
        if (command && (!receipts.length || (command.attachmentId && receipts.some(({ document, version }) => document !== command.attachmentId || version !== existing.version)))) return reportChanged;
        const pasts = pastsOf(receipts), asked = command?.reopenAs;
        const chosen = asked ? pasts.get(`${asked.status} ${asked.reportReceivedAt && Date.parse(asked.reportReceivedAt) / 1000}`) : pasts.size === 1 ? receipts : undefined;
        if (!chosen?.[0]) return !command ? reopenUncertain : { ...reopenUncertain, value: { ...reopenUncertain.value,
            alternatives: [...pasts.values()].flatMap(([past]) => past ? { status: past.previous, reportReceivedAt: past.date } : []) } };
        if (command && existing.reportReceivedAt?.getTime() === fallback?.getTime() && !chosen.some(past => past.inherited)) fallback = null;
        values.status ??= chosen[0].previous;
        values.reportReceivedAt = chosen[0].date;
    } else if (command) {
        if (!waitingStates.some(state => state === existing.status)
            || (command.attachmentId && itemsWithResults(tx, existing.patientId, [existing.id]).size)) return reportChanged;
        if (command.attachmentId && command.expected && !tx.select({ id: attachments.id }).from(attachments).where(and(eq(attachments.id, command.attachmentId),
            eq(attachments.patientId, existing.patientId), eq(attachments.documentSourceRef, command.expected.sourceRef), eq(attachments.documentRevision, command.expected.revision),
            eq(attachments.documentFreshnessEpoch, command.expected.freshnessEpoch), gt(attachments.size, 0),
            sql`substr(${attachments.data}, -1) glob '[A-Za-z0-9+/=]'`)).get()) return reportDocumentChanged;
        values.status = 'report_received';
        const dated = parent.reportReceivedAt && tx.select({ id: servicePrescriptionItems.id }).from(servicePrescriptionItems)
            .where(and(eq(servicePrescriptionItems.prescriptionId, parent.id), isNotNull(servicePrescriptionItems.reportReceivedAt))).get();
        inherited = parent.status === 'report_received' && parent.reportReceivedAt !== null && !dated;
        values.reportReceivedAt = existing.reportReceivedAt ?? (inherited ? parent.reportReceivedAt : null) ?? new Date();
    }
    const nextStatus = values.status;
    if (surface === 'network' && nextStatus === 'cancelled' && existing.status !== 'cancelled'
        && itemsWithResults(tx, existing.patientId, [existing.id]).has(existing.id)) {
        return { status: 409, value: { code: 'linked_result', error: 'La voce ha già un risultato e resta sulla ricetta.' } };
    }
    const updated = tx.update(servicePrescriptionItems).set({ ...values, version: expectedVersion + 1 })
        .where(and(eq(servicePrescriptionItems.id, context.id), eq(servicePrescriptionItems.version, expectedVersion))).run();
    if (updated.changes !== 1) throw new Error('Service prescription item update did not write exactly one row');
    const dateChanged = values.reportReceivedAt !== undefined && seconds(values.reportReceivedAt) !== seconds(existing.reportReceivedAt);
    if ((nextStatus !== undefined && nextStatus !== existing.status) || dateChanged) {
        const countLinked = command !== undefined || !waitingStates.some(state => state === nextStatus);
        reconcilePrescription(tx, context, surface, parent, command?.reportAction === 'reopen', countLinked, fallback);
    }
    writeAuditEventInTransaction(tx, serviceAuditInput(context, surface, 'service.prescription_item.updated', 'service_prescription_item', context.id, {
        changedFields: listChangedFields(values, ['updatedAt']), resourceVersion: expectedVersion + 1,
        flags: [...receiptFlags(existing, nextStatus), ...(inherited ? ['report-date:inherited'] : []),
            ...(command?.reportAction === 'receive' && command.attachmentId ? [REPORT_DOCUMENT + command.attachmentId] : [])],
    }));
    return { status: 200, value: { success: true, ...(command?.reportAction === 'reopen' && nextStatus !== undefined && { reopenedAs: nextStatus, ...(values.reportReceivedAt && { reportReceivedAt: values.reportReceivedAt }) }) } };
}

export async function deleteHostServicePrescriptionItem(context: HostContext & { id: string }, expectedVersion: number): Promise<MutationResponse> {
    return dbServer.transaction((tx): MutationResponse => {
        const existing = tx.select().from(servicePrescriptionItems).where(eq(servicePrescriptionItems.id, context.id)).get();
        if (!existing) return { status: 404, value: { error: 'Service prescription item not found' } };
        const parent = tx.select({ patientId: servicePrescriptions.patientId }).from(servicePrescriptions).where(eq(servicePrescriptions.id, existing.prescriptionId)).get();
        if (!parent || parent.patientId !== existing.patientId || !activeParentExists(tx, existing.patientId)) return { status: 404, value: { error: 'Not found' } };
        if (existing.version !== expectedVersion) return { status: 409, value: buildPrescriptionVersionConflictPayload('service_prescription_item', expectedVersion, context.id, selectServicePrescriptionItemConflictSnapshot(tx, context.id)) };
        detachPrescriptionObservations(tx, context, existing.patientId, eq(observations.servicePrescriptionItemId, existing.id));
        const deleted = tx.delete(servicePrescriptionItems).where(and(eq(servicePrescriptionItems.id, context.id), eq(servicePrescriptionItems.version, expectedVersion))).run();
        if (deleted.changes !== 1) throw new Error('Service prescription item delete did not remove exactly one row');
        writeAuditEventInTransaction(tx, serviceAuditInput(context, 'host', 'service.prescription_item.deleted', 'service_prescription_item', context.id,
            { resourceVersion: expectedVersion }));
        return { status: 200, value: { success: true } };
    }, { behavior: 'immediate' });
}

type CompletePrescriptionResult = MutationResponse
    | { status: 200; value: { id: string; version: number; idempotent: true } };

function samePrescriptionCreate(existing: Record<string, unknown>, values: Record<string, unknown>): boolean {
    const { createdAt, updatedAt, ...requested } = values;
    return Object.entries(requested).every(([key, value]) => value instanceof Date
        ? (existing[key] as Date | null)?.getTime() === Math.floor(value.getTime() / 1000) * 1000
        : (existing[key] ?? null) === (value ?? null));
}

export async function createCompleteNetworkServicePrescription(
    context: NetworkPatientContext, rawBody: Record<string, unknown>,
): Promise<CompletePrescriptionResult> {
    const parentUnsealed = firstUnsealedField('service_prescriptions', rawBody);
    if (parentUnsealed) return unsealedPrescriptionRefusal(parentUnsealed);
    const parent = servicePrescriptionCreateSchema.safeParse({ ...rawBody, patientId: context.patientId });
    const inputItems = rawBody.items;
    if (!parent.success || !parent.data.id || !Array.isArray(inputItems) || !inputItems.length || inputItems.length > 500) {
        return badRequest('Payload non valido');
    }
    const normalized = normalizeServicePrescriptionCreate(parent.data);
    if (!normalized.ok) return badRequest(normalized.error);
    const items: { body: ServicePrescriptionItemCreatePayload; values: typeof servicePrescriptionItems.$inferInsert }[] = [];
    const ids = new Set([normalized.values.id]);
    for (const [index, raw] of inputItems.entries()) {
        const parsed = servicePrescriptionItemCreateSchema.safeParse(raw);
        if (!parsed.success || !parsed.data.id || ids.has(parsed.data.id)
            || parsed.data.prescriptionId !== normalized.values.id || parsed.data.ordinal !== index + 1) {
            return badRequest('Payload non valido');
        }
        const unsealed = firstUnsealedField('service_prescription_items', raw);
        if (unsealed) return unsealedPrescriptionRefusal(unsealed);
        const item = normalizeServicePrescriptionItemCreate(parsed.data, { patientId: context.patientId });
        if (!item.ok) return badRequest(item.error);
        ids.add(parsed.data.id);
        items.push({ body: parsed.data, values: item.values });
    }
    const authorizeCommit = await prepareNetworkPatientCommitGuard(context, NETWORK_SERVICE_PRESCRIPTION_WRITE_CAPABILITY);
    try {
        return dbServer.transaction((tx): CompletePrescriptionResult => {
            const denial = authorizeCommit(tx);
            if (denial) return denial;
            if (!activeParentExists(tx, context.patientId) || !patientIsInScope(tx, context.patientId, context.scopeAmbulatoryId)) {
                return { status: 404, value: { error: 'Not found' } };
            }
            const id = normalized.values.id;
            const existing = tx.select().from(servicePrescriptions).where(eq(servicePrescriptions.id, id)).get();
            if (existing) {
                const rows = tx.select().from(servicePrescriptionItems).where(eq(servicePrescriptionItems.prescriptionId, id)).all();
                const receipt = tx.select({ metadata: auditEvents.redactedMetadata }).from(auditEvents).where(and(
                    eq(auditEvents.actorRef, context.session.userId), eq(auditEvents.sourceSurface, 'native'),
                    eq(auditEvents.eventType, 'service.prescription.created'), eq(auditEvents.outcome, 'success'),
                    eq(auditEvents.subjectType, 'service_prescription'), eq(auditEvents.subjectRef, id),
                )).get();
                const metadata = parseRedactedMetadata(receipt?.metadata ?? null);
                if (metadata?.changedFields?.includes('items') && metadata.flags?.includes(`paired-client:${context.pairedClient.clientId}`)
                    && samePrescriptionCreate(existing, normalized.values) && rows.length === items.length
                    && items.every(({ values }) => rows.some(row => row.id === values.id && samePrescriptionCreate(row, values)))) {
                    return { status: 200, value: { id, version: 1, idempotent: true } };
                }
                return { status: 409, value: { error: 'Prescription ID already exists' } };
            }
            const inserted = tx.insert(servicePrescriptions).values(normalized.values).run();
            if (inserted.changes !== 1) throw new Error('Service prescription create did not write exactly one row');
            writeAuditEventInTransaction(tx, serviceAuditInput(context, 'network', 'service.prescription.created', 'service_prescription', normalized.values.id,
                { changedFields: listChangedFields(rawBody, ['id']), resourceVersion: 1 }));
            for (const { body } of items) {
                refusedUnlessCreated(createServicePrescriptionItemInTransaction(tx, context, body, 'network', null));
            }
            return { status: 201, value: { id, version: 1 } };
        }, { behavior: 'immediate' });
    } catch (error) {
        if (error instanceof ServicePrescriptionSetRefused) return error.response;
        throw error;
    }
}

export async function createNetworkScopedServicePrescription(context: NetworkPatientContext, rawBody: Record<string, unknown>): Promise<MutationResponse> {
    const unsealed = firstUnsealedField('service_prescriptions', rawBody);
    if (unsealed) return unsealedPrescriptionRefusal(unsealed);
    const parsed = servicePrescriptionCreateSchema.safeParse({ ...rawBody, patientId: context.patientId });
    if (!parsed.success) return badRequest('Payload non valido');
    const normalized = normalizeServicePrescriptionCreate(parsed.data);
    if (!normalized.ok) return badRequest(normalized.error);
    const authorizeCommit = await prepareNetworkPatientCommitGuard(context as NetworkWriteContext, NETWORK_SERVICE_PRESCRIPTION_WRITE_CAPABILITY);
    return dbServer.transaction((tx): MutationResponse => {
        const denial = authorizeCommit?.(tx);
        if (denial) return denial;
        if (!activeParentExists(tx, context.patientId) || !patientIsInScope(tx, context.patientId, context.scopeAmbulatoryId)) return { status: 404, value: { error: 'Not found' } };
        if (tx.select({ id: servicePrescriptions.id }).from(servicePrescriptions)
            .where(eq(servicePrescriptions.id, normalized.values.id)).get()) {
            return { status: 409, value: { error: 'Prescription ID already exists' } };
        }
        const inserted = tx.insert(servicePrescriptions).values(normalized.values).run();
        if (inserted.changes !== 1) throw new Error('Service prescription create did not write exactly one row');
        writeAuditEventInTransaction(tx, serviceAuditInput(context, 'network', 'service.prescription.created', 'service_prescription', normalized.values.id,
            { changedFields: listChangedFields(rawBody, ['id']), resourceVersion: 1 }));
        return { status: 201, value: { id: normalized.values.id, version: 1 } };
    }, { behavior: 'immediate' });
}

export async function updateNetworkScopedServicePrescription(context: NetworkPrescriptionContext, rawBody: Record<string, unknown>): Promise<MutationResponse> {
    const unsealed = firstUnsealedField('service_prescriptions', rawBody);
    if (unsealed) return unsealedPrescriptionRefusal(unsealed);
    const parsed = servicePrescriptionUpdateSchema.safeParse(rawBody);
    if (!parsed.success) return badRequest('Payload non valido');
    return updateServicePrescription({ ...context, id: context.prescriptionId }, parsed.data, 'network');
}

export async function createNetworkScopedServicePrescriptionItem(context: NetworkWriteContext, rawBody: Record<string, unknown>): Promise<MutationResponse> {
    const unsealed = firstUnsealedField('service_prescription_items', rawBody);
    if (unsealed) return unsealedPrescriptionRefusal(unsealed);
    const parsed = servicePrescriptionItemCreateSchema.safeParse(rawBody);
    if (!parsed.success) return badRequest('Payload non valido');
    return createServicePrescriptionItem(context, parsed.data, 'network');
}

export async function updateNetworkScopedServicePrescriptionItem(context: NetworkItemContext, rawBody: Record<string, unknown>): Promise<MutationResponse> {
    const unsealed = firstUnsealedField('service_prescription_items', rawBody);
    if (unsealed) return unsealedPrescriptionRefusal(unsealed);
    if (hasOwn(rawBody, 'reportAction')) return badRequest('Payload non valido');
    const parsed = servicePrescriptionItemUpdateSchema.safeParse(rawBody);
    if (!parsed.success) return badRequest('Payload non valido');
    return updateServicePrescriptionItem({ ...context, id: context.itemId }, parsed.data, 'network',
        await prepareNetworkPatientCommitGuard(context, NETWORK_SERVICE_PRESCRIPTION_WRITE_CAPABILITY));
}

export async function readServiceCatalog(searchParams: URLSearchParams) {
    const q = searchParams.get('q')?.trim();
    const code = searchParams.get('code')?.trim().toUpperCase();
    const countOnly = searchParams.get('count') === '1';
    const limit = Math.min(Math.max(Number.parseInt(searchParams.get('limit') || '40', 10) || 40, 1), 100);

    if (countOnly) {
        const row = await dbServer.select({ total: sql<number>`count(*)` }).from(serviceCatalogEntries).get();
        return { count: Number(row?.total || 0) };
    }
    if (code) {
        const row = await dbServer.select().from(serviceCatalogEntries).where(eq(serviceCatalogEntries.serviceCode, code)).get();
        return row ? [row] : [];
    }
    if (q) {
        const pattern = `%${q}%`;
        return dbServer.select()
            .from(serviceCatalogEntries)
            .where(sql`${serviceCatalogEntries.serviceCode} LIKE ${pattern} OR ${serviceCatalogEntries.displayName} LIKE ${pattern} OR ${serviceCatalogEntries.synonyms} LIKE ${pattern}`)
            .orderBy(asc(serviceCatalogEntries.displayName))
            .limit(limit);
    }
    return dbServer.select().from(serviceCatalogEntries).orderBy(asc(serviceCatalogEntries.displayName)).limit(limit);
}

export function readNetworkPatientOpenLoops(patientId: string, ambulatoryId: string) {
    return dbServer.transaction((tx) => {
        const member = tx.select({ id: patientsToAmbulatories.patientId }).from(patientsToAmbulatories)
            .where(and(eq(patientsToAmbulatories.patientId, patientId),
                eq(patientsToAmbulatories.ambulatoryId, ambulatoryId), ofActivePatient(patientsToAmbulatories.patientId))).get();
        if (!member) return null;
        const prescriptions = tx.select().from(servicePrescriptions).where(eq(servicePrescriptions.patientId, patientId)).limit(1025).all();
        const items = tx.select().from(servicePrescriptionItems).where(eq(servicePrescriptionItems.patientId, patientId)).limit(1025).all();
        const sourceObservations = tx.select().from(observations).where(eq(observations.patientId, patientId)).limit(1025).all();
        if (Math.max(prescriptions.length, items.length, sourceObservations.length) > 1024) {
            throw new Error('Open-loop source limit exceeded');
        }
        return readPatientOpenLoopProjection({ patientId, ambulatoryId, now: new Date(),
            prescriptions,
            items: items.map(item => ({ ...item, codeSystem: item.codeSystem ?? undefined, serviceCode: item.serviceCode ?? undefined })),
            observations: sourceObservations,
        });
    });
}
