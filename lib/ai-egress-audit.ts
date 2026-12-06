import { appendFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import {
    evaluateEgress,
    type EgressEntityCounts,
    type EvaluateEgressInput,
    type EgressGateResult,
    type EgressGateStatus,
} from './ai-egress-gate';

export interface EgressGateAuditRecord {
    timestamp: string;
    payloadSha256: string;
    lane: string;
    status: EgressGateStatus;
    entityCounts: EgressEntityCounts;
}

export const PROVIDER_EGRESS_AUDIT_PROVIDERS = ['chatgpt_subscription', 'openai', 'anthropic'] as const;
export const PROVIDER_EGRESS_AUDIT_LANES = ['patient_insight', 'smart_import', 'document_synthesis', 'treatment_reasoning', 'dossier_step_entries'] as const;
export const PROVIDER_EGRESS_AUDIT_STATUSES = ['allowed', 'closed_pending_redaction_lane', 'blocked_residual_entities', 'denied', 'completed', 'failed', 'discarded'] as const;
export type ProviderEgressAuditRecord = Readonly<{
    timestamp: string; payloadSha256: string;
    provider: typeof PROVIDER_EGRESS_AUDIT_PROVIDERS[number]; lane: typeof PROVIDER_EGRESS_AUDIT_LANES[number];
    status: typeof PROVIDER_EGRESS_AUDIT_STATUSES[number]; entityCounts: EgressEntityCounts; reason?: string;
}>;
const AUDIT_REASON = /^[a-z][a-z_]{0,47}$/u;

function appendRecord(record: EgressGateAuditRecord | ProviderEgressAuditRecord): void {
    const auditPath = getEgressGateAuditPath();
    mkdirSync(path.dirname(auditPath), { recursive: true });
    appendFileSync(auditPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function getEgressGateAuditPath(): string {
    const dataDir = process.env.MEDIFLOW_DATA_DIR
        || (process.platform === 'darwin'
            ? path.join(os.homedir(), 'Library', 'Application Support', 'MediFlow')
            : path.join(os.homedir(), '.mediflow'));
    return path.join(dataDir, 'ai', 'egress-gate', 'audit.ndjson');
}

export function appendEgressGateAudit(input: {
    text: string;
    lane: string;
    status: EgressGateStatus;
    entityCounts: EgressEntityCounts;
    timestamp?: Date;
}): EgressGateAuditRecord {
    const record: EgressGateAuditRecord = {
        timestamp: (input.timestamp ?? new Date()).toISOString(),
        payloadSha256: createHash('sha256').update(input.text, 'utf8').digest('hex'),
        lane: input.lane,
        status: input.status,
        entityCounts: { ...input.entityCounts },
    };
    appendRecord(record);
    return record;
}

/** Records a decision or an outcome for the exact prepared wire bytes, never the original text. */
export function appendProviderEgressAudit(input: {
    payload: string;
    provider: ProviderEgressAuditRecord['provider'];
    lane: ProviderEgressAuditRecord['lane'];
    status: ProviderEgressAuditRecord['status'];
    entityCounts: EgressEntityCounts;
    reason?: string;
    timestamp?: Date;
}): ProviderEgressAuditRecord {
    const { payload, provider, lane, status, reason } = input;
    const timestamp = input.timestamp === undefined ? new Date().toISOString() : new Date(Date.prototype.getTime.call(input.timestamp)).toISOString();
    const entities = ['person', 'date', 'phone', 'address', 'tax_id', 'email', 'organization', 'identifier', 'other'];
    if (typeof payload !== 'string' || !payload || !(PROVIDER_EGRESS_AUDIT_PROVIDERS as readonly string[]).includes(provider)
        || !(PROVIDER_EGRESS_AUDIT_LANES as readonly string[]).includes(lane)
        || !(PROVIDER_EGRESS_AUDIT_STATUSES as readonly string[]).includes(status)
        || (reason !== undefined && (status !== 'denied' || typeof reason !== 'string' || !AUDIT_REASON.test(reason)))) throw new Error('Invalid egress audit');
    const entityCounts: EgressEntityCounts = {};
    for (const [type, count] of Object.entries(input.entityCounts)) {
        if (!entities.includes(type) || !Number.isSafeInteger(count) || count < 0 || count > 4096) throw new Error('Invalid egress audit');
        entityCounts[type] = count;
    }
    const record: ProviderEgressAuditRecord = Object.freeze({
        timestamp,
        payloadSha256: createHash('sha256').update(payload, 'utf8').digest('hex'),
        provider, lane, status, entityCounts, ...(reason === undefined ? {} : { reason }),
    });
    appendRecord(record);
    return record;
}

// This server-side composition point is the future egress chokepoint. Keeping
// filesystem I/O here preserves evaluateEgress as a pure, browser-safe Layer 1.
export function evaluateAndAuditEgress(input: EvaluateEgressInput): EgressGateResult {
    const result = evaluateEgress(input);
    appendEgressGateAudit({
        text: input.text,
        lane: input.lane,
        status: result.status,
        entityCounts: result.entityCounts,
    });
    return result;
}
