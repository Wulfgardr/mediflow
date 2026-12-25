import { archiveGenerationForSession } from './security/archive-session-generation';
/* paired-network admission remains at the route; this export preserves its write boundary. */
import { requestIdFromRequest } from './security/audit';
import { entryExpectedVersion, entryJsonObject, prepareEntryCreate, prepareEntryUpdate } from './entry-write-input';
import { createEntryOperation, createEntryWithFollowUpOperation, updateEntryOperation } from './entry-write-operation';
import { localLegacyRevisionProtection } from './diary-revision-legacy-write';
import { NETWORK_CHECKUP_WRITE_CAPABILITY, prepareNetworkCheckupCreate } from './network-checkup-write';
import { isSealedValue } from './network-patient-lifecycle';
import type { NetworkWriteContext } from './network-write-context';
import { prepareNetworkPatientCommitGuard } from './network-patient-commit-authority';

export const NETWORK_ENTRY_WRITE_CAPABILITY = 'network.replica.write-clinical-diary';

type Context = NetworkWriteContext & { patientId: string };
type UpdateContext = Context & { entryId: string };
type Result = { status: 200 | 201 | 400 | 401 | 403 | 404 | 409 | 413; value: Record<string, unknown> };

const FORBIDDEN_WRITE = new Set(['aiSummary', 'documentInsights', 'documentInsightId', 'sourceDocumentId']);
const FORBIDDEN_CREATE = new Set(['patientId', 'createdAt', 'updatedAt', 'version']);
const FORBIDDEN_UPDATE = new Set(['patientId', 'createdAt', 'updatedAt']);
const SEALED_FIELDS = ['title', 'content', 'metadata', 'attachments', 'deletionReason'] as const;
const hasOwn = (input: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(input, key);

function networkBoundary(body: Record<string, unknown>, forbidden: Set<string>): Result | null {
    for (const field of FORBIDDEN_WRITE) {
        if (hasOwn(body, field)) return { status: 403,
            value: { error: 'Network diary write boundary excludes AI/document-derived fields' } };
    }
    for (const field of forbidden) {
        if (hasOwn(body, field)) return { status: 400,
            value: { error: `Network diary write boundary rejects client-controlled ${field}` } };
    }
    for (const field of SEALED_FIELDS) {
        const value = body[field];
        const empty = field === 'attachments'
            ? value === undefined || value === null || value === ''
            : value === undefined || value === null;
        if (!empty && !isSealedValue(value)) return { status: 400,
            value: { error: field === 'attachments'
                ? 'Network diary attachment references must be sealed with ENC:'
                : `Network diary ${field} must be sealed with ENC:` } };
    }
    return null;
}

function audit(context: Context) {
    return {
        archiveGeneration: archiveGenerationForSession(context.session), actorType: 'user' as const, actorRef: context.session.userId,
        sourceSurface: 'native' as const, requestId: requestIdFromRequest(context.request),
        flags: ['auth:paired-client', `paired-client:${context.pairedClient.clientId}`, 'scope:ambulatory'],
    };
}

export async function createNetworkScopedEntry(context: Context, body: Record<string, unknown>): Promise<Result> {
    const { followUp: requestedFollowUp, ...visit } = body;
    const boundary = networkBoundary(visit, FORBIDDEN_CREATE);
    if (boundary) return boundary;
    const prepared = prepareEntryCreate(visit, 'network', context.patientId);
    if (!prepared.ok) return { status: prepared.status, value: { error: prepared.error } };
    if (requestedFollowUp !== undefined) {
        const fields = entryJsonObject(requestedFollowUp);
        if (!fields || !hasOwn(fields, 'id') || !hasOwn(visit, 'id')) return { status: 400, value: { error: 'Invalid follow-up' } };
        const followUp = prepareNetworkCheckupCreate(fields, context.patientId);
        if (!followUp.ok) return followUp.response;
        const shared = { mode: 'network' as const, scopeAmbulatoryId: context.scopeAmbulatoryId, audit: audit(context),
            authorizeCommit: await prepareNetworkPatientCommitGuard(context, [NETWORK_ENTRY_WRITE_CAPABILITY, NETWORK_CHECKUP_WRITE_CAPABILITY]) };
        return createEntryWithFollowUpOperation({ ...shared, patientId: context.patientId, id: prepared.id,
            values: prepared.values, changedFields: prepared.changedFields }, { ...shared, ...followUp.input });
    }
    const authorizeCommit = await prepareNetworkPatientCommitGuard(context, NETWORK_ENTRY_WRITE_CAPABILITY);
    return createEntryOperation({ patientId: context.patientId, id: prepared.id,
        values: prepared.values, changedFields: prepared.changedFields, mode: 'network',
        scopeAmbulatoryId: context.scopeAmbulatoryId, audit: audit(context), authorizeCommit });
}

export async function updateNetworkScopedEntry(context: UpdateContext, body: Record<string, unknown>): Promise<Result> {
    if (entryExpectedVersion(body.version) === null) {
        return { status: 400, value: { error: 'Version is required' } };
    }
    const boundary = networkBoundary(body, FORBIDDEN_UPDATE);
    if (boundary) return boundary;
    const prepared = prepareEntryUpdate(body, 'network');
    if (!prepared.ok) return { status: prepared.status, value: { error: prepared.error } };
    const authorizeCommit = await prepareNetworkPatientCommitGuard(context, NETWORK_ENTRY_WRITE_CAPABILITY);
    const legacyRevisionProtection = context.session.authChannel === 'native'
        ? localLegacyRevisionProtection(context.request, body.legacyRevisionProtection) : undefined;
    return updateEntryOperation({ request: context.request, legacyRevisionProtection, patientId: context.patientId, entryId: context.entryId,
        expectedVersion: prepared.expectedVersion, values: prepared.values,
        changedFields: prepared.changedFields, mode: 'network',
        scopeAmbulatoryId: context.scopeAmbulatoryId, audit: audit(context), authorizeCommit });
}
