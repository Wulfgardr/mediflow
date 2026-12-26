import type Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { pendingAgentVisitCount } from './agent-cassette-queue';
import { readSqliteArchiveGeneration } from './archive-generation';
import { addableOperations, approvedOperations, clinicalContentAllowed, compatibleMandate, validAgentOperations, MANDATE_MAX_DURATION_MS, type AgentMandate, type AgentOperation } from './agent-mandate-contract';
import { AgentMandateDenied, createAgentMandateStore } from './agent-mandate-store';
import type { AgentPrincipal } from './agent-pairing-store';

export type AgentRegistration = {
    id: string;
    name: string;
    templateRef: string;
    lastRenewalAt: number | null;
    expiresAt: number | null;
    revokedAt: number | null;
    consented: boolean;
    addable: AgentOperation[];
};

export class PendingAgentVisitsChanged extends Error {}
export class ApprovedAgentsChanged extends Error {}

export const AGENT_REGISTRATION_TOKEN = /^mfr_[A-Za-z0-9_-]{43}$/u;
const digest = (domain: string, ...parts: string[]) => createHash('sha256').update(JSON.stringify([domain, ...parts]));
export const registrationTokenHash = (token: string) => digest('mediflow.agent.registration.hash.v1', token).digest('hex');
const grantToken = (token: string, mandateRef: string) => 'mfa_' + digest('mediflow.agent.unlock.bearer.v1', token, mandateRef).digest('base64url');

const registrations = `FROM agent_registrations AS registration
    JOIN agent_pairing_requests AS pairing ON pairing.id=registration.id
    JOIN agent_mandates AS template ON template.id=registration.template_ref`;
const grants = `FROM agent_unlock_grants AS grant
    JOIN agent_registrations AS registration ON registration.id=grant.agent_ref
    JOIN agent_pairing_requests AS pairing ON pairing.id=registration.id`;
const grantProjection = `grant.agent_ref AS agentRef, grant.mandate_ref AS mandateRef, pairing.name, pairing.operations`;
type Grant = { agentRef: string; mandateRef: string; name: string; operations: string };
const registered = `registration.id, registration.template_ref AS templateRef, registration.current_mandate_ref AS currentRef, registration.revoked_at AS revokedAt, pairing.operations, template.provider, template.allows_clinical_egress AS allowsClinicalEgress`;
type Registered = { id: string; templateRef: string; currentRef: string | null; revokedAt: number | null; operations: string; provider: AgentMandate['provider']; allowsClinicalEgress: number };

export function createAgentRegistrationStore(database: Database.Database, now = Date.now) {
    const mandates = createAgentMandateStore(database, now);
    const generation = () => readSqliteArchiveGeneration(database);

    function actorUnlocked(actorRef: string): boolean {
        return Boolean(database.prepare("SELECT 1 FROM users WHERE id=? AND role='admin' AND (locked_until IS NULL OR locked_until<=?)")
            .get(actorRef, Math.floor(now() / 1000)));
    }

    function written(result: Database.RunResult): void {
        if (result.changes !== 1) throw new AgentMandateDenied();
    }

    function audit(event: string, mandate: AgentMandate, agentRef: string, time: number, added: AgentOperation[] = []): void {
        written(database.prepare(`INSERT INTO audit_events(event_id,schema_version,event_type,occurred_at,outcome,actor_type,actor_ref,
            subject_type,subject_ref,source_surface,proposer_ref,mandate_ref,model_provider,redacted_metadata,created_at)
            VALUES (?,1,?,?,'success','user',?,'agent_operation',?,'web',?,?,?,?,?)`)
            .run(randomUUID(), event, time, mandate.actorRef, agentRef, agentRef, mandate.id, mandate.provider,
                added.length ? JSON.stringify({ flags: added.map(operation => 'operation:' + operation) }) : null, Math.floor(time / 1000)));
    }

    function operationsUnder(agentRef: string, requested: readonly AgentOperation[], mandate: AgentMandate): AgentOperation[] {
        const added = database.prepare<[string, string, string, string], AgentOperation>(`SELECT substr(flag.value,11)
            FROM audit_events AS event, json_each(event.redacted_metadata,'$.flags') AS flag
            WHERE event.subject_type='agent_operation' AND event.subject_ref=? AND +event.event_type='agent.mandate.renewed'
            AND +event.actor_ref=? AND event.proposer_ref=? AND event.outcome='success' AND event.source_surface='web'
            AND event.mandate_ref=? AND flag.value LIKE 'operation:%'`).pluck().all(agentRef, mandate.actorRef, agentRef, mandate.id);
        return approvedOperations(requested, mandate.operations.filter(operation => added.includes(operation)));
    }

    function owned(id: string, actorRef: string, archiveGeneration: string) {
        return database.prepare<[string, string, string], Registered>(`SELECT ${registered} ${registrations}
            WHERE registration.id=? AND template.actor_ref=? AND template.archive_generation=?`).get(id, actorRef, archiveGeneration);
    }

    function approved({ id, templateRef, currentRef, operations }: Registered) {
        const template = mandates.read(templateRef)!;
        const requested: unknown = JSON.parse(operations);
        if (!validAgentOperations(requested) || !compatibleMandate(template, requested)) return null;
        return { template, requested, operations: currentRef === null ? requested : operationsUnder(id, requested, mandates.read(currentRef)!) };
    }

    const consented = ({ provider, allowsClinicalEgress }: Registered) => clinicalContentAllowed(provider, allowsClinicalEgress);
    const manageable = (row: Registered | undefined) => row?.revokedAt === null && consented(row) && approved(row);

    function issue(id: string, { template, requested }: { template: AgentMandate; requested: AgentOperation[] }, operations: AgentOperation[], unlockRef: string): void {
        const { provider, allowsClinicalEgress, publicKey, wrappedPrivateKey, actorRef, archiveGeneration } = template;
        const mandate = mandates.create({ id: randomUUID(), durationMs: MANDATE_MAX_DURATION_MS, operations,
            provider, allowsClinicalEgress, publicKey, wrappedPrivateKey }, actorRef, archiveGeneration);
        written(database.prepare('INSERT INTO agent_unlock_grants(mandate_ref,agent_ref,unlock_ref) VALUES (?,?,?)').run(mandate.id, id, unlockRef));
        written(database.prepare('UPDATE agent_registrations SET current_mandate_ref=? WHERE id=?').run(mandate.id, id));
        audit('agent.mandate.renewed', mandate, id, mandate.createdAt, operations.filter(operation => !requested.includes(operation)));
    }

    function activePrincipal(grant: Grant): AgentPrincipal | null {
        const requested: unknown = JSON.parse(grant.operations);
        if (!validAgentOperations(requested)) return null;
        const mandate = mandates.admit(grant.mandateRef, requested[0]);
        const { id: mandateRef, actorRef, expiresAt, provider: modelProvider, allowsClinicalEgress, publicKey, archiveGeneration } = mandate;
        if (!compatibleMandate(mandate, requested) || !actorUnlocked(actorRef)) return null;
        return { agentRef: grant.agentRef, mandateRef, actorRef, name: grant.name, expiresAt, modelProvider, allowsClinicalEgress, publicKey,
            archiveGeneration, operations: operationsUnder(grant.agentRef, requested, mandate) };
    }

    return {
        operationsUnder,
        register(agentRef: string, template: AgentMandate): void {
            if (!database.inTransaction || !actorUnlocked(template.actorRef)) throw new AgentMandateDenied();
            written(database.prepare('INSERT INTO agent_registrations(id,template_ref) VALUES (?,?)').run(agentRef, template.id));
            audit('agent.client.registered', template, agentRef, now());
        },
        registrationCredential(id: string, claim: string): { token: string } | null {
            if (!database.inTransaction) throw new AgentMandateDenied();
            const row = database.prepare(`SELECT registration.revoked_at AS revokedAt, template.archive_generation AS archiveGeneration
                ${registrations} WHERE registration.id=?`).get(id) as { revokedAt: number | null; archiveGeneration: string } | undefined;
            if (!row) return null;
            if (row.revokedAt !== null || row.archiveGeneration !== generation()) throw new AgentMandateDenied();
            const token = 'mfr_' + digest('mediflow.agent.registration.v1', id, claim).digest('base64url');
            written(database.prepare('UPDATE agent_registrations SET token_hash=? WHERE id=? AND (token_hash IS NULL OR token_hash=?)')
                .run(registrationTokenHash(token), id, registrationTokenHash(token)));
            return { token };
        },
        hasActiveRegistration(actorRef: string, archiveGeneration: string): boolean {
            return Boolean(database.prepare(`SELECT 1 ${registrations}
                WHERE template.actor_ref=? AND template.archive_generation=? AND registration.revoked_at IS NULL LIMIT 1`)
                .get(actorRef, archiveGeneration));
        },
        list(actorRef: string): AgentRegistration[] {
            const rows = database.prepare<[string, string], Registered & Omit<AgentRegistration, 'addable' | 'consented'>>(`SELECT ${registered}, pairing.name,
                current.created_at AS lastRenewalAt,
                iif(current.revoked_at IS NULL, current.expires_at, NULL) AS expiresAt ${registrations} LEFT JOIN agent_mandates AS current ON current.id=registration.current_mandate_ref
                WHERE template.actor_ref=? AND template.archive_generation=? ORDER BY pairing.name, registration.id`)
                .all(actorRef, generation());
            return rows.map(row => {
                const agent = manageable(row);
                return { id: row.id, name: row.name, templateRef: row.templateRef, lastRenewalAt: row.lastRenewalAt, expiresAt: row.expiresAt, revokedAt: row.revokedAt, consented: consented(row), addable: agent ? addableOperations(agent.operations) : [] };
            });
        },
        revoke(id: string, actorRef: string, expectedGeneration: string, expectedPendingVisits?: number): void {
            database.transaction(() => {
                const row = owned(id, actorRef, expectedGeneration);
                if (!row || expectedGeneration !== generation()) throw new AgentMandateDenied();
                if (row.revokedAt !== null) return;
                if (expectedPendingVisits !== undefined && pendingAgentVisitCount(database, actorRef, expectedGeneration, id) !== expectedPendingVisits) {
                    throw new PendingAgentVisitsChanged();
                }
                const time = now();
                written(database.prepare('UPDATE agent_registrations SET revoked_at=? WHERE id=?').run(time, id));
                database.prepare('UPDATE agent_clients SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(time, id);
                audit('agent.client.revoked', mandates.read(row.currentRef ?? row.templateRef)!, id, time);
            }).immediate();
        },
        revokeMandate(mandateRef: string, actorRef: string, expectedGeneration: string, confirmed: readonly string[]): void {
            database.transaction(() => {
                mandates.revoke(mandateRef, actorRef, expectedGeneration);
                const stopped = database.prepare<[string], string>('SELECT id FROM agent_registrations WHERE template_ref=? AND revoked_at IS NULL').pluck().all(mandateRef);
                if (!stopped.every(id => confirmed.includes(id))) throw new ApprovedAgentsChanged();
                for (const id of stopped) this.revoke(id, actorRef, expectedGeneration);
            }).immediate();
        },
        renew(actorRef: string, expectedGeneration: string, unlockRef: string): void {
            database.transaction(() => {
                if (generation() !== expectedGeneration || !actorUnlocked(actorRef)) throw new AgentMandateDenied();
                const rows = database.prepare<[string, string, string], Registered>(`SELECT ${registered}
                    ${registrations} WHERE template.actor_ref=? AND template.archive_generation=? AND registration.revoked_at IS NULL
                    AND NOT EXISTS (SELECT 1 FROM agent_unlock_grants WHERE agent_ref=registration.id AND unlock_ref=?)`)
                    .all(actorRef, expectedGeneration, unlockRef);
                for (const row of rows) {
                    const agent = approved(row);
                    if (agent) issue(row.id, agent, agent.operations, unlockRef);
                }
            }).immediate();
        },
        extend(id: string, actorRef: string, expectedGeneration: string, unlockRef: string, added: AgentOperation[] = []): void {
            database.transaction(() => {
                const agent = manageable(owned(id, actorRef, expectedGeneration));
                if (!agent || generation() !== expectedGeneration || !actorUnlocked(actorRef)) throw new AgentMandateDenied();
                const offered = addableOperations(agent.requested), operations = approvedOperations(agent.operations, added);
                if (!added.every(operation => offered.includes(operation))) throw new AgentMandateDenied();
                if (!added.length || operations.length > agent.operations.length) issue(id, agent, operations, unlockRef);
            }).immediate();
        },
        retrieve(token: string) {
            if (!AGENT_REGISTRATION_TOKEN.test(token)) throw new AgentMandateDenied();
            return database.transaction(() => {
                const grant = database.prepare(`SELECT ${grantProjection} ${grants}
                    WHERE registration.token_hash=? AND registration.revoked_at IS NULL AND registration.current_mandate_ref=grant.mandate_ref`)
                    .get(registrationTokenHash(token)) as Grant | undefined;
                const principal = grant && activePrincipal(grant);
                if (!principal) throw new AgentMandateDenied();
                const { agentRef, mandateRef, expiresAt } = principal, bearer = grantToken(token, mandateRef);
                written(database.prepare('UPDATE agent_unlock_grants SET token_hash=? WHERE mandate_ref=?').run(registrationTokenHash(bearer), mandateRef));
                return { agentRef, mandateRef, issuedAt: mandates.read(mandateRef)!.createdAt, expiresAt, token: bearer };
            }).immediate();
        },
        principal(token: string): AgentPrincipal | null {
            if (!database.inTransaction) return null;
            const grant = database.prepare(`SELECT ${grantProjection} ${grants}
                WHERE grant.token_hash=? AND registration.revoked_at IS NULL AND registration.current_mandate_ref=grant.mandate_ref`)
                .get(registrationTokenHash(token)) as Grant | undefined;
            try { return grant ? activePrincipal(grant) : null; }
            catch (error) { if (error instanceof AgentMandateDenied) return null; throw error; }
        },
        registrationForCassette(agentRef: string, mandateRef: string) {
            return database.prepare(`SELECT pairing.operations, registration.revoked_at AS revokedAt ${grants}
                WHERE grant.agent_ref=? AND grant.mandate_ref=?`)
                .get(agentRef, mandateRef) as { operations: string; revokedAt: number | null } | undefined;
        },
        permissions(actorRef: string, expectedGeneration: string) {
            if (generation() !== expectedGeneration) throw new AgentMandateDenied();
            const time = now();
            const rows = database.prepare<[number, number, string, string], {
                provider: AgentMandate['provider']; operations: string; expiresAt: number; external: number;
            }>(`SELECT m.provider, m.operations, m.expires_at AS expiresAt, m.allows_clinical_egress AS external
                FROM agent_mandates AS m
                LEFT JOIN agent_unlock_grants AS g ON g.mandate_ref=m.id
                LEFT JOIN agent_registrations AS r ON r.id=g.agent_ref AND r.current_mandate_ref=m.id AND r.revoked_at IS NULL
                WHERE m.revoked_at IS NULL AND m.expires_at>? AND m.created_at<=? AND m.actor_ref=? AND m.archive_generation=?
                    AND (g.mandate_ref IS NULL OR r.id IS NOT NULL) ORDER BY m.expires_at`)
                .all(time, time, actorRef, expectedGeneration);
            return rows.map(({ operations, external, ...row }) => ({ ...row, operations: JSON.parse(operations),
                allowsClinicalEgress: external === 1, revokedAt: null }));
        },
        listOneOffMandates(actorRef: string): AgentMandate[] {
            const renewed = new Set(database.prepare('SELECT mandate_ref FROM agent_unlock_grants').pluck().all());
            return mandates.list(actorRef).filter(mandate => !renewed.has(mandate.id));
        },
    };
}
