import { logServerError } from '../server-error-log';
import { auditOrigin, type BackupOrigin } from '../backup-import-provenance';
import { buildAifaCatalogManifest, parseStoredAifaCatalogManifest, type AifaCatalogManifest } from '../aifa-catalog';
import { assertArchiveRequestInTransaction } from './archive-request-context';
import crypto from 'crypto';
import { and, desc, eq, gte, ne } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { hasValidLocalApiToken } from './local-api-auth';
import { auditEvents } from '../schema';
import type { dbServer } from '../db-server';
import type { ServerSession } from './server-session';
import { archiveGenerationForSession } from './archive-session-generation';
import { assertArchiveGeneration } from '../archive-generation';
import { parseProfileNotesCommitJournal, type ProfileNotesCommitJournal } from '../../packages/patient-profile-contracts/src/notes-commit';

import { parsePatientDocumentCreateJournal, type PatientDocumentCreateJournal } from '../patient-document-create-journal';
import { dossierAcquisitionReceiptSchema, type DossierAcquisitionReceipt } from '../dossier-acquisition-receipt';

export const AUDIT_SCHEMA_VERSION = 1 as const;

export const AUDIT_EVENT_TYPES = [
    'network.pairing.offer.created',
    'network.pairing.offer.redeemed',
    'network.pairing.client.revoked',
    'backup.portable.imported',
    'backup.provenance.unattested',
    'backup.audit.imported',
    'backup.therapy-command.imported',
    'auth.login.succeeded',
    'auth.login.failed',
    'auth.logout',
    'auth.lock',
    'auth.soap_active_role.enrolled',
    'auth.checkup_active_role.enrolled',
    'auth.checkup_active_role.revoked',
    'patient.created',
    'patient.create.retired',
    'patient.create.issued',
    'patient.updated',
    'patient.deleted',
    'patient.restored',
    // WUL-306 (ADR 0066): explicit admin erasure of a soft-deleted patient + cascade
    'patient.purged',
    'checkup.created',
    'checkup.updated',
    'checkup.deleted',
    'visit.committed',
    'entry.created',
    'entry.updated',
    'entry.deleted',
    'therapy.created',
    'therapy.updated',
    'therapy.deleted',
    'observation.created',
    'observation.updated',
    'observation.deleted',
    /* WUL-194 W5 S1, paired document domain boundary. */
    'attachment.created',
    'attachment.updated',
    'attachment.deleted',
    'dossier.acquisition.recorded',
    'dossier.acquisition.withdrawn',
    'prosthetic.prescription.created',
    'prosthetic.prescription.updated',
    'prosthetic.prescription.deleted',
    'service.prescription.created',
    'service.prescription.updated',
    'service.prescription.deleted',
    'service.prescription_item.created',
    'service.prescription_item.updated',
    'service.prescription_item.deleted',
    'siss.handoff.created',
    'siss.handoff.updated',
    'siss.handoff.deleted',
    'patient.siss.prescription.launch',
    'settings.updated',
    'territorial.packs.initialized',
    'territorial.packs.migrated',
    'territorial.packs.changed',
    /* ADR 0178: finestre, blocchi e scarto confermato della conservazione. */
    'retention.windows.changed',
    'retention.hold.placed',
    'retention.hold.released',
    'retention.fascicolo.discarded',
    'reference_data.aifa.updated',
    'reference_data.drug_catalog.updated',
    'ambulatory.created',
    'ambulatory.updated',
    'ambulatory.deleted',
    'ambulatory.cleared',
    'ai.review.accepted',
    'ai.review.rejected',
    /* terminal PHI-safe outcome for the fixed synthetic cloud-provider probe. */
    'ai.provider_probe.executed',
    'ai.provider_egress.executed',
    'ai.provider_egress.settings_changed',
    /* terminal PHI-safe audit for the bounded semantic-query operation. */
    'agent.cassette.opened',
    'agent.cassette.correction.opened',
    'agent.cassette.superseded',
    'agent.item.deposited',
    'agent.cassette.closed',
    'agent.item.applied',
    'agent.visit.applied',
    'agent.item.discarded',
    'agent.visit.decided',
    'agent.visit.discarded',
    'agent.visit.confirmation.denied',
    'agent.client.approved',
    'agent.mandate.created',
    'agent.mandate.revoked',
    'agent.context.exported',
    'agent.context.cleared',
    'agent.semantic_query.executed',
    /* non-terminal PHI-safe attempt emitted by generic AIP ports. */
    'agent.operation.attempted',
    'local_operation.changed',
    /* PHI-safe receipt for the host-owned WHO reference-data boundary. */
    'reference_data.icd11.search',
    'reference_data.icd11.code_check',
] as const;

export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];
export type AuditOutcome = 'success' | 'failure' | 'denied';
export type AuditActorType = 'user' | 'system';
export type AuditSubjectType = 'backup' | 'audit_event' | 'therapy_command' | 'session' | 'active_role_attestation' | 'patient' | 'ambulatory' | 'checkup' | 'entry' | 'therapy' | 'observation' | 'attachment' | 'prosthetic_prescription' | 'service_prescription' | 'service_prescription_item' | 'siss_handoff' | 'settings' | 'ai_review' | 'agent_operation' | 'reference_data' | 'network_pairing';
export type AuditSourceSurface = 'web' | 'native' | 'api' | 'job' | 'agent';
export type AgentAuditProvenance = Readonly<{ proposerRef: string; mandateRef: string; modelProvider: 'openai' | 'anthropic' | 'local' }>;
export type AuditAuthContext = 'session' | 'local-token' | 'anonymous';

export type AuditContext = {
    actorType: AuditActorType;
    actorRef: string;
    sourceSurface: AuditSourceSurface;
    authContext: AuditAuthContext;
    archiveGeneration?: string;
};

export const AUDIT_SOURCE_SURFACE_HEADER = 'x-mediflow-source-surface';

export type AifaAuditChange = {
    mode: 'remote' | 'manual' | 'clear' | 'legacy-replace';
    before: AifaCatalogManifest | null;
    after: AifaCatalogManifest | null;
    forcedReduction: boolean;
};

export type AuditRedactedMetadata = {
    profileNotesCommit?: ProfileNotesCommitJournal;
    patientDocumentCreate?: PatientDocumentCreateJournal;
    dossierAcquisition?: DossierAcquisitionReceipt;
    aifaCatalog?: AifaAuditChange;
    changedFields?: string[];
    resourceVersion?: number;
    counts?: number;
    flags?: string[];
    reasonCode?: string;
};

type AuditWriteInput = {
    agentProvenance?: AgentAuditProvenance;
    archiveGeneration?: string;
    eventType: AuditEventType;
    outcome: AuditOutcome;
    actorType: AuditActorType;
    actorRef: string;
    subjectType: AuditSubjectType;
    subjectRef?: string | null;
    sourceSurface: AuditSourceSurface;
    occurredAt?: Date;
    requestId?: string | null;
    redactedMetadata?: AuditRedactedMetadata | null;
};

/* host-derived identity/correlation only; the patient core owns event and subject. */
export type RequiredAuditContext = Pick<AuditWriteInput, 'actorType' | 'actorRef' | 'sourceSurface' | 'requestId'> & {
    flags: string[];
    agentProvenance?: AgentAuditProvenance;
    archiveGeneration: string | undefined;
};

export type AuditRequestWriteInput = {
    eventType: AuditEventType;
    outcome?: AuditOutcome;
    subjectType: AuditSubjectType;
    subjectRef?: string | null;
    redactedMetadata?: AuditRedactedMetadata | null;
};

type AuditListFilters = {
    origin?: BackupOrigin;
    limit?: number;
    eventType?: AuditEventType;
    outcome?: AuditOutcome;
    subjectType?: AuditSubjectType;
    actorRef?: string;
    occurredAfter?: Date;
};

export type AuditRecord = {
    origin: BackupOrigin;
    schemaVersion: number;
    proposerRef: string | null;
    mandateRef: string | null;
    modelProvider: string | null;
    eventId: string;
    eventType: AuditEventType;
    occurredAt: string;
    outcome: AuditOutcome;
    actorType: AuditActorType;
    actorRef: string;
    subjectType: AuditSubjectType;
    subjectRef: string | null;
    sourceSurface: AuditSourceSurface;
    requestId: string | null;
    redactedMetadata: AuditRedactedMetadata | null;
    createdAt: string | null;
};

export type AuditSummary = {
    importedEvents: number;
    unattestedEvents: number;
    totalEvents: number;
    distinctActors: number;
    outcomes: Record<AuditOutcome, number>;
    sourceSurfaces: Record<AuditSourceSurface, number>;
    subjectTypes: Record<AuditSubjectType, number>;
    topEventTypes: Array<{ eventType: AuditEventType; count: number }>;
    isTruncated: boolean;
};

export function auditSourceSurfaceFromRequest(
    request: Request | null | undefined,
    fallback: AuditSourceSurface
): AuditSourceSurface {
    const value = request?.headers.get(AUDIT_SOURCE_SURFACE_HEADER)?.trim().toLowerCase();
    switch (value) {
        case 'web':
        case 'native':
        case 'api':
        case 'job':
            return value;
        default:
            return fallback;
    }
}

export function auditContextFromSession(session: ServerSession | null | undefined): AuditContext {
    if (session?.authChannel === 'native') {
        return {
            actorType: 'user',
            actorRef: session.userId,
            sourceSurface: 'native',
            authContext: 'local-token',
            archiveGeneration: archiveGenerationForSession(session),
        };
    }

    if (session?.authChannel === 'system' || session?.id === 'local-api') {
        return {
            actorType: 'system',
            actorRef: 'local-api',
            sourceSurface: 'api',
            authContext: 'local-token',
            archiveGeneration: archiveGenerationForSession(session),
        };
    }

    return {
        actorType: 'user',
        actorRef: session?.userId || 'anonymous',
        sourceSurface: 'web',
        authContext: session?.userId ? 'session' : 'anonymous',
        archiveGeneration: archiveGenerationForSession(session),
    };
}

export function auditContextFromRequest(
    request: Request,
    session: ServerSession | null | undefined
): AuditContext {
    if (hasValidLocalApiToken(request)) {
        if (session?.userId && session.id !== 'local-api') {
            return {
                actorType: 'user',
                actorRef: session.userId,
                sourceSurface: 'native',
                authContext: 'local-token',
                archiveGeneration: archiveGenerationForSession(session),
            };
        }

        return {
            actorType: 'system',
            actorRef: 'local-api',
            sourceSurface: 'api',
            authContext: 'local-token',
            archiveGeneration: archiveGenerationForSession(session),
        };
    }

    return auditContextFromSession(session);
}

export function withAuditContextMetadata(
    context: AuditContext,
    metadata: AuditRedactedMetadata | null | undefined
): AuditRedactedMetadata | null {
    return sanitizeAuditMetadata({
        ...(metadata ?? {}),
        flags: [...(metadata?.flags ?? []), `auth:${context.authContext}`],
    });
}

export function hashAuditRef(value: string): string {
    const normalized = value.trim().toLowerCase();
    const digest = crypto.createHash('sha256').update(normalized).digest('hex');
    return `sha256:${digest.slice(0, 16)}`;
}

export function requestIdFromRequest(request: Request): string | null {
    const value = request.headers.get('x-request-id')?.trim();
    return normalizeToken(value);
}

export function buildAuditWriteInputFromRequest(
    request: Request,
    session: ServerSession | null | undefined,
    input: AuditRequestWriteInput
): AuditWriteInput {
    const context = auditContextFromRequest(request, session);
    return {
        eventType: input.eventType,
        outcome: input.outcome ?? 'success',
        archiveGeneration: context.archiveGeneration, actorType: context.actorType,
        actorRef: context.actorRef,
        subjectType: input.subjectType,
        subjectRef: input.subjectRef ?? null,
        sourceSurface: context.sourceSurface,
        requestId: requestIdFromRequest(request),
        redactedMetadata: withAuditContextMetadata(context, input.redactedMetadata),
    };
}

export async function safeWriteAuditEventFromRequest(
    request: Request,
    session: ServerSession | null | undefined,
    input: AuditRequestWriteInput,
    errorLabel = '[MediFlow] Audit write failed:'
): Promise<void> {
    try {
        await writeAuditEvent(buildAuditWriteInputFromRequest(request, session, input));
    } catch (error) {
        logServerError(errorLabel, error);
    }
}

export function sanitizeAuditMetadata(value: AuditRedactedMetadata | null | undefined): AuditRedactedMetadata | null {
    if (!value) return null;

    const changedFields = sanitizeTokenList(value.changedFields);
    const flags = sanitizeTokenList(value.flags);
    const reasonCode = normalizeToken(value.reasonCode);
    const resourceVersion = normalizeCount(value.resourceVersion);
    const counts = normalizeCount(value.counts);

    const sanitized: AuditRedactedMetadata = {};
    if (value.profileNotesCommit !== undefined) {
        const journal = parseProfileNotesCommitJournal(value.profileNotesCommit);
        if (!journal) throw new Error('Invalid profile notes commit audit metadata');
        sanitized.profileNotesCommit = journal;
    }
    if (value.patientDocumentCreate !== undefined) {
        const command = parsePatientDocumentCreateJournal(value.patientDocumentCreate);
        if (!command) throw new Error('Invalid patient document create audit metadata');
        sanitized.patientDocumentCreate = command;
    }
    if (value.dossierAcquisition !== undefined) {
        sanitized.dossierAcquisition = dossierAcquisitionReceiptSchema.parse(value.dossierAcquisition);
    }
    const change = value.aifaCatalog;
    if (change && (change.mode === 'remote' || change.mode === 'manual' || change.mode === 'clear' || change.mode === 'legacy-replace') && typeof change.forcedReduction === 'boolean') {
        const canonical = (manifest: AifaCatalogManifest | null): AifaCatalogManifest | null => {
            if (!manifest) return null;
            const parsed = parseStoredAifaCatalogManifest(JSON.stringify(manifest));
            return parsed ? buildAifaCatalogManifest(parsed, parsed) : null;
        };
        sanitized.aifaCatalog = { mode: change.mode, before: canonical(change.before), after: canonical(change.after), forcedReduction: change.forcedReduction };
    }
    if (changedFields.length > 0) sanitized.changedFields = changedFields;
    if (flags.length > 0) sanitized.flags = flags;
    if (reasonCode) sanitized.reasonCode = reasonCode;
    if (resourceVersion !== null) sanitized.resourceVersion = resourceVersion;
    if (counts !== null) sanitized.counts = counts;

    return Object.keys(sanitized).length > 0 ? sanitized : null;
}

export function listChangedFields(body: Record<string, unknown>, excluded: string[] = []): string[] {
    const excludedKeys = new Set(excluded);
    return sanitizeTokenList(
        Object.entries(body)
            .filter(([key, value]) => !excludedKeys.has(key) && value !== undefined)
            .map(([key]) => key),
    );
}

export function classifyPatientMutationEvent(previousIsArchived: boolean | null, nextIsArchived: boolean | undefined): AuditEventType {
    if (previousIsArchived === true && nextIsArchived === false) {
        return 'patient.restored';
    }
    return 'patient.updated';
}

function buildAuditEventRow(input: AuditWriteInput): typeof auditEvents.$inferInsert {
    const provenance = input.agentProvenance;
    if (input.sourceSurface === 'agent') {
        if (input.actorType !== 'user' || !provenance
            || ![provenance.proposerRef, provenance.mandateRef].every(ref => typeof ref === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(ref))
            || !['openai', 'anthropic', 'local'].includes(provenance.modelProvider)) throw new Error('Invalid agent audit provenance');
    } else if (provenance !== undefined) throw new Error('Agent audit requires agent surface');
    const occurredAt = input.occurredAt ?? new Date();
    const redactedMetadata = sanitizeAuditMetadata(input.redactedMetadata);
    const journal = redactedMetadata?.profileNotesCommit;
    if (journal && (input.eventType !== 'patient.updated' || input.outcome !== 'success' || input.subjectType !== 'patient'
        || input.actorType !== 'user' || input.sourceSurface !== 'web' || occurredAt.getTime() !== journal.receipt.committedAt)) {
        throw new Error('Invalid profile notes commit audit event');
    }
    const create = redactedMetadata?.patientDocumentCreate;
    if (create && (journal || input.actorType !== 'user' || input.requestId !== create.commandId
        || input.archiveGeneration !== create.archiveGeneration || !['native', 'web'].includes(input.sourceSurface)
        || input.outcome !== 'success' || (create.patientId === null
            ? !['patient.create.retired', 'patient.create.issued'].includes(input.eventType) || input.subjectType !== 'agent_operation' || input.subjectRef != null
            : input.eventType !== 'patient.created' || input.subjectType !== 'patient' || input.subjectRef !== create.patientId))) {
        throw new Error('Invalid patient document create audit event');
    }
    const dossier = redactedMetadata?.dossierAcquisition;
    const dossierEvent = input.eventType === 'dossier.acquisition.recorded' || input.eventType === 'dossier.acquisition.withdrawn';
    if (dossierEvent !== Boolean(dossier) || (dossier && (journal || create || input.subjectType !== 'attachment'
        || input.subjectRef !== dossier.attachmentId || input.outcome !== 'success' || input.sourceSurface !== 'web'
        || dossier.revision < 1))) throw new Error('Invalid dossier acquisition audit event');
    const eventId = create ? (input.eventType === 'patient.create.issued' ? `${create.commandId}:issued` : create.commandId) : journal?.receipt.reference ?? uuidv4();
    return {
        eventId,
        proposerRef: provenance?.proposerRef ?? null,
        mandateRef: provenance?.mandateRef ?? null,
        modelProvider: provenance?.modelProvider ?? null,
        schemaVersion: AUDIT_SCHEMA_VERSION,
        eventType: input.eventType,
        occurredAt,
        outcome: input.outcome,
        actorType: input.actorType,
        actorRef: input.actorRef,
        subjectType: input.subjectType,
        subjectRef: input.subjectRef ?? null,
        sourceSurface: input.sourceSurface,
        requestId: input.requestId ?? null,
        redactedMetadata: redactedMetadata ? JSON.stringify(redactedMetadata) : null,
        createdAt: journal ? occurredAt : new Date(),
    };
}

/* mandatory clinical audit insert on the caller's authoritative SQLite transaction. */
export function writeAuditEventInTransaction(
    tx: Pick<Parameters<Parameters<typeof dbServer.transaction>[0]>[0], 'insert' | 'get'>,
    input: AuditWriteInput,
): string {
    assertArchiveGeneration(tx, input.archiveGeneration);
    assertArchiveRequestInTransaction(tx);
    const row = buildAuditEventRow(input);
    const result = tx.insert(auditEvents).values(row).run();
    if (result.changes !== 1) {
        throw new Error('Required audit insert did not write exactly one event');
    }
    return row.eventId;
}

export async function writeAuditEvent(input: AuditWriteInput): Promise<string> {
    const { dbServer } = await import('../db-server');
    const row = buildAuditEventRow(input);
    await dbServer.insert(auditEvents).values(row);
    return row.eventId;
}

export async function listAuditEvents(filters: AuditListFilters = {}): Promise<AuditRecord[]> {
    const { dbServer } = await import('../db-server');
    const limit = normalizeLimit(filters.limit);
    const origin = filters.origin ?? 'local';
    const clauses = [eq(auditOrigin(auditEvents.eventId), origin)];
    if (!filters.eventType) clauses.push(ne(auditEvents.eventType, 'backup.audit.imported'), ne(auditEvents.eventType, 'backup.therapy-command.imported'));

    if (filters.eventType) clauses.push(eq(auditEvents.eventType, filters.eventType));
    if (filters.outcome) clauses.push(eq(auditEvents.outcome, filters.outcome));
    if (filters.subjectType) clauses.push(eq(auditEvents.subjectType, filters.subjectType));
    if (filters.actorRef) clauses.push(eq(auditEvents.actorRef, filters.actorRef));
    if (filters.occurredAfter) clauses.push(gte(auditEvents.occurredAt, filters.occurredAfter));

    const whereClause = clauses.length > 1 ? and(...clauses) : clauses[0];
    const rows = whereClause
        ? await dbServer.select().from(auditEvents).where(whereClause).orderBy(desc(auditEvents.occurredAt)).limit(limit)
        : await dbServer.select().from(auditEvents).orderBy(desc(auditEvents.occurredAt)).limit(limit);

    return rows.map((row) => ({
        origin,
        schemaVersion: row.schemaVersion,
        eventId: row.eventId,
        proposerRef: row.proposerRef ?? null,
        mandateRef: row.mandateRef ?? null,
        modelProvider: row.modelProvider ?? null,
        eventType: row.eventType as AuditEventType,
        occurredAt: toIsoString(row.occurredAt) ?? new Date(0).toISOString(),
        outcome: row.outcome as AuditOutcome,
        actorType: row.actorType as AuditActorType,
        actorRef: row.actorRef,
        subjectType: row.subjectType as AuditSubjectType,
        subjectRef: row.subjectRef ?? null,
        sourceSurface: row.sourceSurface as AuditSourceSurface,
        requestId: row.requestId ?? null,
        redactedMetadata: parseRedactedMetadata(row.redactedMetadata),
        createdAt: toIsoString(row.createdAt),
    }));
}

export function summarizeAuditEvents(records: AuditRecord[], isTruncated = false): AuditSummary {
    const outcomes: Record<AuditOutcome, number> = {
        success: 0,
        failure: 0,
        denied: 0,
    };
    const sourceSurfaces: Record<AuditSourceSurface, number> = {
        web: 0,
        native: 0,
        api: 0,
        job: 0,
        agent: 0,
    };
    const subjectTypes: Record<AuditSubjectType, number> = {
        backup: 0,
        audit_event: 0,
        therapy_command: 0,
        session: 0,
        active_role_attestation: 0,
        patient: 0,
        ambulatory: 0,
        checkup: 0,
        entry: 0,
        therapy: 0,
        observation: 0,
        attachment: 0,
        prosthetic_prescription: 0,
        service_prescription: 0,
        service_prescription_item: 0,
        siss_handoff: 0,
        settings: 0,
        ai_review: 0,
        agent_operation: 0,
        reference_data: 0,
        network_pairing: 0,
    };
    const eventTypeCounts = new Map<AuditEventType, number>();
    const actors = new Set<string>();

    const localRecords = records.filter(record => record.origin === 'local');
    for (const record of localRecords) {
        outcomes[record.outcome] += 1;
        sourceSurfaces[record.sourceSurface] += 1;
        subjectTypes[record.subjectType] += 1;
        eventTypeCounts.set(record.eventType, (eventTypeCounts.get(record.eventType) ?? 0) + 1);
        actors.add(record.actorRef);
    }

    const topEventTypes = Array.from(eventTypeCounts.entries())
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .slice(0, 5)
        .map(([eventType, count]) => ({ eventType, count }));

    return {
        totalEvents: localRecords.length,
        importedEvents: records.filter(record => record.origin === 'imported').length,
        unattestedEvents: records.filter(record => record.origin === 'unattested').length,
        distinctActors: actors.size,
        outcomes,
        sourceSurfaces,
        subjectTypes,
        topEventTypes,
        isTruncated,
    };
}

function sanitizeTokenList(values: unknown): string[] {
    if (!Array.isArray(values)) return [];

    const deduped = new Set<string>();
    for (const value of values) {
        const normalized = normalizeToken(value);
        if (normalized) deduped.add(normalized);
    }
    return Array.from(deduped);
}

function normalizeToken(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    const normalized = trimmed.replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 80);
    return normalized.length > 0 ? normalized : null;
}

function normalizeCount(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    const normalized = Math.trunc(value);
    return normalized >= 0 ? normalized : null;
}

function normalizeLimit(value: number | undefined): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 50;
    const normalized = Math.trunc(value);
    if (normalized <= 0) return 50;
    return Math.min(normalized, 200);
}

export function parseRedactedMetadata(value: string | null): AuditRedactedMetadata | null {
    if (!value) return null;
    try {
        return sanitizeAuditMetadata(JSON.parse(value));
    } catch {
        return null;
    }
}

function toIsoString(value: Date | string | number | null): string | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
