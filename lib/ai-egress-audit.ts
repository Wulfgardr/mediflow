import { appendFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

import { isProviderEgressCapability, type ProviderEgressCapability, type ProviderEgressProvider } from './ai-provider-egress/provider-egress-routes';
import { getDataDir } from './data-dir';
import type { EgressEntityCounts, EgressGateStatus } from './ai-egress-gate';

export interface EgressGateAuditRecord {
    timestamp: string;
    payloadSha256: string;
    lane: string;
    status: EgressGateStatus;
    entityCounts: EgressEntityCounts;
}

export type ChatGptEgressAuditRecord = EgressGateAuditRecord & {
    provider: 'chatgpt_subscription';
};

function appendRecord(record: object): void {
    const auditPath = getEgressGateAuditPath();
    mkdirSync(path.dirname(auditPath), { recursive: true });
    appendFileSync(auditPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function getEgressGateAuditPath(): string {
    return path.join(process.env.MEDIFLOW_DATA_DIR || getDataDir(), 'ai', 'egress-gate', 'audit.ndjson');
}

/** The caller supplies the exact prepared wire bytes, never the original text.
 * This records a gate decision; it does not attest transmission or grant it. */
export function appendChatGptEgressAudit(input: {
    payload: string;
    lane: 'patient_insight' | 'smart_import' | 'document_synthesis' | 'treatment_reasoning';
    status: EgressGateStatus;
    entityCounts: EgressEntityCounts;
    timestamp?: Date;
}): ChatGptEgressAuditRecord {
    const { payload, lane, status, timestamp: at = new Date() } = input;
    const timestamp = new Date(Date.prototype.getTime.call(at)).toISOString();
    const lanes = ['patient_insight', 'smart_import', 'document_synthesis', 'treatment_reasoning'];
    const entities = ['person', 'date', 'phone', 'address', 'tax_id', 'email', 'organization', 'identifier', 'other'];
    if (typeof payload !== 'string' || !payload || !lanes.includes(lane)
        || !['allowed', 'closed_pending_redaction_lane', 'blocked_residual_entities'].includes(status)) throw new Error('Invalid egress audit');
    const entityCounts: EgressEntityCounts = {};
    for (const [type, count] of Object.entries(input.entityCounts)) {
        if (!entities.includes(type) || !Number.isSafeInteger(count) || count < 0 || count > 4096) throw new Error('Invalid egress audit');
        entityCounts[type] = count;
    }
    const record: ChatGptEgressAuditRecord = {
        timestamp,
        payloadSha256: createHash('sha256').update(payload, 'utf8').digest('hex'),
        provider: 'chatgpt_subscription', lane, status, entityCounts,
    };
    appendRecord(record);
    return record;
}

export function appendProviderEgressAudit(input: {
    payload: string;
    provider: ProviderEgressProvider;
    capability: ProviderEgressCapability;
    model: string;
    dataClass: 'synthetic' | 'pseudonymized';
}): void {
    if (!isProviderEgressCapability(input.capability)) throw new Error('Invalid egress audit');
    appendRecord({ timestamp: new Date().toISOString(), payloadSha256: createHash('sha256').update(input.payload, 'utf8').digest('hex'),
        lane: input.capability, provider: input.provider, model: input.model, dataClass: input.dataClass, status: 'sent' });
}
