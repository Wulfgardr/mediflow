import type Database from 'better-sqlite3';
import { createHash, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { readSqliteArchiveGeneration, ArchiveReplacedError } from './archive-generation';
import { validMandateInput, type AgentMandateInput } from './agent-mandate-contract';
import { AgentMandateDenied, createAgentMandateStore } from './agent-mandate-store';
import { agentBearerHash } from './agent-pairing-store';
import { createAgentRegistrationStore } from './agent-registration-store';
import {
    defaultLocalKitPath, installLocalKitPatientReference, LocalKitPathError,
    removeLocalKitPatientContext, writeLocalKitPatientContext,
} from './security/agent-local-kit-files';
import { normalizeAgentPatientTaxCode, sealAgentPatientContextEnvelope, type AgentPatientContextInput } from './agent-local-kit-context-contract';

export const LOCAL_KIT_PATH_SETTING_KEY = 'agent.localKitPath';
export const LOCAL_KIT_AGENT_SETTING_KEY = 'agent.localKitAgentRef';
export const LOCAL_KIT_REFERENCE_PARAMETERS_SETTING_KEY = 'agent.localKitPatientReferenceKey';
export const LOCAL_KIT_AGENT_NAME = 'Codex · Ambulatorio';
const newReferenceSalt = () => 'v2:' + randomBytes(32).toString('hex');

function derivePatientReferenceKey(database: Database.Database, agentRef: string, salt: string): string {
    const row = database.prepare('SELECT token_hash FROM agent_registrations WHERE id=? AND revoked_at IS NULL').get(agentRef) as
        { token_hash: string | null } | undefined;
    if (!row?.token_hash || !/^[a-f0-9]{64}$/u.test(row.token_hash)) throw new AgentMandateDenied();
    const key = hkdfSync('sha256', Buffer.from(row.token_hash, 'hex'), Buffer.from(salt.slice(3), 'hex'),
        'mediflow.agent.local-kit.patient-reference.v2', 32);
    return Buffer.from(key).toString('hex');
}

export class LocalKitReferenceUnavailable extends Error {}

export type AgentLocalKitStatus = {
    kitPath: string;
    kitPathConfigured: boolean;
    connected: boolean;
    active: boolean;
    agentRef: string | null;
    expiresAt: number | null;
    lastRenewalAt: number | null;
    cleanupPending?: true;
};

export type AgentLocalKitConnection = {
    agentRef: string;
    mandateRef: string;
    expiresAt: number;
    bearerToken: string;
    registrationToken: string;
    patientReferenceKey: string;
};

const hash = (domain: string, value: string) => createHash('sha256').update(JSON.stringify([domain, value])).digest('hex');

function readSetting(database: Database.Database, key: string): string | null {
    const row = database.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value: string } | undefined;
    return row && typeof row.value === 'string' && row.value.length > 0 ? row.value : null;
}

function writeSetting(database: Database.Database, key: string, value: string): void {
    database.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
}

function deleteSetting(database: Database.Database, key: string): void {
    database.prepare('DELETE FROM settings WHERE key=?').run(key);
}

function auditSettingUpdate(database: Database.Database, actorRef: string, key: string, time: number): void {
    database.prepare(`INSERT INTO audit_events(event_id,schema_version,event_type,occurred_at,outcome,actor_type,actor_ref,
        subject_type,subject_ref,source_surface,created_at)
        VALUES (?,1,'settings.updated',?,'success','user',?,'settings',?,'web',?)`)
        .run(randomUUID(), time, actorRef, key, Math.floor(time / 1000));
}

export function createAgentLocalKitStore(database: Database.Database, now = Date.now) {
    const mandates = createAgentMandateStore(database, now);
    const registrations = createAgentRegistrationStore(database, now);

    function actorUnlocked(actorRef: string): boolean {
        return Boolean(database.prepare("SELECT 1 FROM users WHERE id=? AND role='admin' AND (locked_until IS NULL OR locked_until<=?)")
            .get(actorRef, Math.floor(now() / 1000)));
    }

    function revokeExistingAgent(agentRef: string, actorRef: string, generation: string, expectedPendingVisits?: number): boolean {
        const row = database.prepare(`SELECT registration.template_ref AS templateRef, registration.current_mandate_ref AS currentRef,
            registration.revoked_at AS revokedAt
            FROM agent_registrations AS registration
            JOIN agent_mandates AS template ON template.id=registration.template_ref
            WHERE registration.id=? AND template.actor_ref=? AND template.archive_generation=?`)
            .get(agentRef, actorRef, generation) as { templateRef: string; currentRef: string | null; revokedAt: number | null } | undefined;
        if (!row) return false;
        const time = now();
        if (row.revokedAt === null) {
            registrations.revoke(agentRef, actorRef, generation, expectedPendingVisits);
        }
        database.prepare('UPDATE agent_clients SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(time, agentRef);
        mandates.revoke(row.templateRef, actorRef, generation);
        if (row.currentRef && row.currentRef !== row.templateRef) {
            mandates.revoke(row.currentRef, actorRef, generation);
        }
        return true;
    }

    return {
        readKitPath(): string {
            return readSetting(database, LOCAL_KIT_PATH_SETTING_KEY) ?? defaultLocalKitPath();
        },
        saveKitPath(kitPath: string, actorRef: string, generation: string): AgentLocalKitStatus {
            database.transaction(() => {
                if (readSqliteArchiveGeneration(database) !== generation) throw new ArchiveReplacedError();
                writeSetting(database, LOCAL_KIT_PATH_SETTING_KEY, kitPath);
                auditSettingUpdate(database, actorRef, LOCAL_KIT_PATH_SETTING_KEY, now());
            }).immediate();
            return this.status(actorRef);
        },
        status(actorRef: string): AgentLocalKitStatus {
            const savedKitPath = readSetting(database, LOCAL_KIT_PATH_SETTING_KEY);
            const kit = { kitPath: savedKitPath ?? defaultLocalKitPath(), kitPathConfigured: savedKitPath !== null };
            const disconnected = { ...kit, connected: false, active: false, agentRef: null, expiresAt: null, lastRenewalAt: null };
            const agentRef = readSetting(database, LOCAL_KIT_AGENT_SETTING_KEY);
            if (!agentRef) return disconnected;
            const generation = readSqliteArchiveGeneration(database);
            const row = database.prepare(`SELECT registration.id,
                registration.revoked_at AS revokedAt,
                registration.current_mandate_ref AS currentMandateRef,
                current.created_at AS lastRenewalAt,
                current.expires_at AS currentExpiresAt,
                current.revoked_at AS currentRevokedAt,
                template.expires_at AS templateExpiresAt,
                template.revoked_at AS templateRevokedAt,
                grant.mandate_ref IS NOT NULL AS granted,
                client.revoked_at AS clientRevokedAt,
                client.expires_at AS clientExpiresAt
                FROM agent_registrations AS registration
                JOIN agent_mandates AS template ON template.id=registration.template_ref
                LEFT JOIN agent_mandates AS current ON current.id=registration.current_mandate_ref
                LEFT JOIN agent_unlock_grants AS grant ON grant.mandate_ref=registration.current_mandate_ref AND grant.agent_ref=registration.id
                LEFT JOIN agent_clients AS client ON client.id=registration.id AND client.mandate_ref=registration.template_ref
                WHERE registration.id=? AND template.actor_ref=? AND template.archive_generation=?`)
                .get(agentRef, actorRef, generation) as {
                    id: string;
                    revokedAt: number | null;
                    currentMandateRef: string | null;
                    lastRenewalAt: number | null;
                    currentExpiresAt: number | null;
                    currentRevokedAt: number | null;
                    templateExpiresAt: number;
                    templateRevokedAt: number | null;
                    granted: 0 | 1;
                    clientRevokedAt: number | null;
                    clientExpiresAt: number | null;
                } | undefined;
            if (!row) return disconnected;
            if (row.revokedAt !== null) return { ...disconnected, agentRef: row.id, cleanupPending: true };
            const currentTime = now();
            if (row.currentMandateRef !== null) {
                const active = row.granted === 1 && row.currentRevokedAt === null && row.currentExpiresAt !== null && row.currentExpiresAt > currentTime;
                return {
                    ...kit,
                    connected: true,
                    active,
                    agentRef: row.id,
                    expiresAt: active ? row.currentExpiresAt : null,
                    lastRenewalAt: row.lastRenewalAt,
                };
            }
            const initialActive = row.templateRevokedAt === null && row.clientRevokedAt === null
                && row.templateExpiresAt > currentTime && (row.clientExpiresAt ?? 0) > currentTime;
            return {
                ...kit,
                connected: true,
                active: initialActive,
                agentRef: row.id,
                expiresAt: initialActive ? Math.min(row.templateExpiresAt, row.clientExpiresAt ?? row.templateExpiresAt) : null,
                lastRenewalAt: row.lastRenewalAt,
            };
        },
        connect(input: AgentMandateInput, actorRef: string, generation: string, kitPath?: string): AgentLocalKitConnection {
            if (!validMandateInput(input) || input.provider !== 'openai' || !input.allowsClinicalEgress) {
                throw new AgentMandateDenied();
            }
            return database.transaction(() => {
                if (readSqliteArchiveGeneration(database) !== generation) throw new ArchiveReplacedError();
                if (!actorUnlocked(actorRef)) throw new AgentMandateDenied();
                const previousAgentRef = readSetting(database, LOCAL_KIT_AGENT_SETTING_KEY);
                if (previousAgentRef) {
                    revokeExistingAgent(previousAgentRef, actorRef, generation);
                }
                const mandate = mandates.create(input, actorRef, generation);
                const agentRef = randomUUID();
                const claim = randomBytes(32).toString('base64url');
                const code = randomBytes(5).toString('hex').slice(0, 8).toUpperCase();
                const createdAt = mandate.createdAt;
                const insertedRequest = database.prepare(`INSERT INTO agent_pairing_requests(id,code,name,operations,claim_hash,created_at,expires_at,status,mandate_ref)
                    VALUES (?,?,?,?,?,?,?,'approved',?)`)
                    .run(agentRef, code, LOCAL_KIT_AGENT_NAME, JSON.stringify(mandate.operations), hash('mediflow.agent.claim.v1', claim), createdAt, createdAt + 300000, mandate.id);
                if (insertedRequest.changes !== 1) throw new AgentMandateDenied();

                registrations.register({
                    id: agentRef,
                    code,
                    name: LOCAL_KIT_AGENT_NAME,
                    operations: mandate.operations,
                    createdAt,
                    expiresAt: createdAt + 300000,
                    status: 'approved',
                    mandateRef: mandate.id,
                }, mandate);
                const registrationCredential = registrations.registrationCredential(agentRef, claim);
                if (!registrationCredential) throw new AgentMandateDenied();

                const bearerToken = 'mfa_' + randomBytes(32).toString('base64url');
                const insertedClient = database.prepare('INSERT INTO agent_clients(id,mandate_ref,name,operations,token_hash,expires_at) VALUES (?,?,?,?,?,?)')
                    .run(agentRef, mandate.id, LOCAL_KIT_AGENT_NAME, JSON.stringify(mandate.operations), agentBearerHash(bearerToken), mandate.expiresAt);
                if (insertedClient.changes !== 1) throw new AgentMandateDenied();

                if (kitPath !== undefined) {
                    writeSetting(database, LOCAL_KIT_PATH_SETTING_KEY, kitPath);
                    auditSettingUpdate(database, actorRef, LOCAL_KIT_PATH_SETTING_KEY, createdAt);
                }
                const salt = newReferenceSalt();
                const patientReferenceKey = derivePatientReferenceKey(database, agentRef, salt);
                writeSetting(database, LOCAL_KIT_AGENT_SETTING_KEY, agentRef);
                writeSetting(database, LOCAL_KIT_REFERENCE_PARAMETERS_SETTING_KEY, salt);
                return {
                    agentRef,
                    mandateRef: mandate.id,
                    expiresAt: mandate.expiresAt,
                    bearerToken,
                    registrationToken: registrationCredential.token,
                    patientReferenceKey,
                };
            }).immediate();
        },
        disconnect(actorRef: string, generation: string, expectedAgentRef?: string, expectedPendingVisits?: number): { agentRef: string; kitPath: string } | null {
            return database.transaction(() => {
                if (readSqliteArchiveGeneration(database) !== generation) throw new ArchiveReplacedError();
                const agentRef = readSetting(database, LOCAL_KIT_AGENT_SETTING_KEY);
                if (expectedAgentRef !== undefined && agentRef !== expectedAgentRef) throw new AgentMandateDenied();
                if (!agentRef || !revokeExistingAgent(agentRef, actorRef, generation, expectedPendingVisits)) return null;
                deleteSetting(database, LOCAL_KIT_REFERENCE_PARAMETERS_SETTING_KEY);
                return { agentRef, kitPath: this.readKitPath() };
            }).immediate();
        },
        finishDisconnect(agentRef: string, generation: string): void {
            database.transaction(() => {
                if (readSqliteArchiveGeneration(database) !== generation) throw new ArchiveReplacedError();
                if (readSetting(database, LOCAL_KIT_AGENT_SETTING_KEY) === agentRef) {
                    deleteSetting(database, LOCAL_KIT_AGENT_SETTING_KEY);
                }
            }).immediate();
        },
        exportContext(context: AgentPatientContextInput, taxCode: string, actorRef: string, generation: string,
            expected: Pick<AgentLocalKitStatus, 'kitPath' | 'agentRef'>) {
            const assertCurrentKit = () => {
                if (readSqliteArchiveGeneration(database) !== generation) throw new ArchiveReplacedError();
                const current = this.status(actorRef);
                if (!current.active || !current.connected || current.agentRef !== expected.agentRef || current.kitPath !== expected.kitPath) {
                    throw new AgentMandateDenied();
                }
            };
            const { key, salt } = database.transaction(() => {
                assertCurrentKit();
                if (!expected.agentRef) throw new AgentMandateDenied();
                const stored = readSetting(database, LOCAL_KIT_REFERENCE_PARAMETERS_SETTING_KEY);
                const salt = stored && /^v2:[a-f0-9]{64}$/u.test(stored) ? stored : newReferenceSalt();
                const key = derivePatientReferenceKey(database, expected.agentRef, salt);
                try {
                    installLocalKitPatientReference(expected.kitPath, key);
                } catch (error) {
                    if (error instanceof LocalKitPathError) throw new LocalKitReferenceUnavailable();
                    throw error;
                }
                if (salt !== stored) writeSetting(database, LOCAL_KIT_REFERENCE_PARAMETERS_SETTING_KEY, salt);
                return { key, salt };
            }).immediate();
            const reference = createHmac('sha256', Buffer.from(key, 'hex')).update(normalizeAgentPatientTaxCode(taxCode)).digest('hex');
            let published = false;
            try {
                return database.transaction(() => {
                    assertCurrentKit();
                    if (readSetting(database, LOCAL_KIT_REFERENCE_PARAMETERS_SETTING_KEY) !== salt) throw new AgentMandateDenied();
                    const envelope = sealAgentPatientContextEnvelope(context, reference, now());
                    this.recordContextAudit('agent.context.exported', actorRef, reference, generation);
                    writeLocalKitPatientContext(expected.kitPath, envelope);
                    published = true;
                    return { exportedAt: envelope.exportedAt, expiresAt: envelope.expiresAt };
                }).immediate();
            } catch (error) {
                if (published) removeLocalKitPatientContext(expected.kitPath, reference);
                throw error;
            }
        },
        recordContextAudit(
            eventType: 'agent.context.exported' | 'agent.context.cleared',
            actorRef: string,
            subjectRef: string,
            generation: string,
        ): void {
            database.transaction(() => {
                if (readSqliteArchiveGeneration(database) !== generation) throw new ArchiveReplacedError();
                if (eventType === 'agent.context.exported') {
                    const current = this.status(actorRef);
                    if (!current.connected || !current.active) throw new AgentMandateDenied();
                }
                const time = now();
                database.prepare(`INSERT INTO audit_events(event_id,schema_version,event_type,occurred_at,outcome,actor_type,actor_ref,
                    subject_type,subject_ref,source_surface,created_at)
                    VALUES (?,1,?,?,'success','user',?,'agent_operation',?,'web',?)`)
                    .run(randomUUID(), eventType, time, actorRef, subjectRef, Math.floor(time / 1000));
            }).immediate();
        },
    };
}
