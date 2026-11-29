import assert from 'node:assert/strict';
import { syntheticWebClientRequest } from './loopback-ingress-test-fixture';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const directory = mkdtempSync(join(tmpdir(), 'mediflow-mandate-lock-'));
process.env.MEDIFLOW_DATA_DIR = directory; process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const { openDbServer } = await import('../db-server.ts');
const database = openDbServer();
const { createAgentMandateStore } = await import('../agent-mandate-store.ts');
const { readSqliteArchiveGeneration } = await import('../archive-generation.ts');
const { completeExactWebP3ApplicationLock } = await import('./web-auth-application-lock-server.ts');
const { createAgentPairingStore } = await import('../agent-pairing-store.ts');
const { createAgentRegistrationStore } = await import('../agent-registration-store.ts');
const { withAuthenticatedAgentTransaction } = await import('./agent-channel.ts');
const { issueSyntheticWebSessionContext } = await import('./web-auth-lifecycle-owner-test-fixture.ts');
const { bootstrapControl, resolve } = await import('./web-auth-lifecycle-owner-adapter.ts');
const generation = readSqliteArchiveGeneration(database);
const store = createAgentMandateStore(database);
test.after(() => { database.close(); rmSync(directory, { recursive: true, force: true }); });
function lockFixture(label: string, reason = 'manual') {
    const actor = `synthetic-mandate-lock-${label}`;
    database.prepare('INSERT INTO users(id,username,role,password_hash,encrypted_master_key,salt) VALUES (?,?,?,?,?,?)').run(actor, actor, 'admin', 'synthetic-hash', 'synthetic-wrapped', 'synthetic-salt');
    const context = issueSyntheticWebSessionContext({ id: actor, username: actor, role: 'admin' }, randomUUID());
    const mandate = store.create({ id: randomUUID(), durationMs: 43200000, operations: ['visita.nota'], provider: 'local', allowsClinicalEgress: false,
        publicKey: 'B' + 'A'.repeat(86) + '=', wrappedPrivateKey: 'ENC:' + 'A'.repeat(16) + ':' + 'A'.repeat(64) }, actor, generation);
    const request = syntheticWebClientRequest('http://127.0.0.1/api/auth/lock', { method: 'POST', headers: { 'x-mediflow-lock-reason': reason } });
    const mutation = Object.freeze({ controlId: context.controlId, ifMatch: context.etag, idempotencyKey: randomUUID() });
    return { context, mandate, mutation, lock: (next = mutation) =>
        completeExactWebP3ApplicationLock({ name: 'mediflow_session', value: context.session.id }, next, request) };
}

for (const reason of ['manual', 'inactivity', 'unrecognized'] as const) test(`${reason} lock removes the Web session and applies the corresponding mandate policy`, async () => {
    const { context, mandate, lock } = lockFixture(reason, reason);
    const result = await lock();
    assert.equal((await result.json()).state, 'server_invalidation_confirmed');
    assert.notEqual(resolve(context.session.id, context.controlId).status, 'active');
    const deposit = () => database.transaction(() => store.admit(mandate.id, 'visita.nota')).immediate();
    if (reason === 'inactivity') { assert.equal(store.read(mandate.id)?.revokedAt, null); assert.equal(deposit().id, mandate.id); }
    else { assert.notEqual(store.read(mandate.id)?.revokedAt, null); assert.throws(deposit, /AGENT_MANDATE_DENIED/); }
});

test('a stale lock fence keeps the Web session and the mandate active', async () => {
    const { context, mandate, mutation, lock } = lockFixture('stale');
    const stale = bootstrapControl();
    assert.ok(stale && stale.etag !== mutation.ifMatch);
    const result = await lock(Object.freeze({ ...mutation, ifMatch: stale.etag }));
    assert.equal((await result.json()).state, 'server_invalidation_unconfirmed');
    assert.equal(resolve(context.session.id, context.controlId).status, 'active');
    assert.equal(store.read(mandate.id)?.revokedAt, null);
    assert.equal((await (await lock(Object.freeze({ ...mutation, idempotencyKey: randomUUID() }))).json()).state, 'server_invalidation_confirmed');
    assert.notEqual(store.read(mandate.id)?.revokedAt, null);
});

test('failed mandate audit retires the Web session and cannot confirm the lock on retry', async () => {
    const { context, mandate, mutation, lock } = lockFixture('failed-audit');
    database.exec(`CREATE TRIGGER synthetic_revoke_audit_failure BEFORE INSERT ON audit_events
        WHEN NEW.event_type='agent.mandate.revoked' BEGIN SELECT RAISE(ABORT,'SYNTHETIC_REVOKE_AUDIT_FAILURE'); END`);
    try {
        const result = await lock();
        assert.equal((await result.json()).state, 'server_invalidation_unconfirmed');
        assert.notEqual(resolve(context.session.id, context.controlId).status, 'active');
        assert.equal(store.read(mandate.id)?.revokedAt, null);
        const etag = result.headers.get('etag')?.slice(1, -1);
        assert.ok(etag && etag !== mutation.ifMatch);
        const replay = await lock();
        assert.equal((await replay.json()).state, 'server_invalidation_unconfirmed');
        const retry = await lock(Object.freeze({ ...mutation, ifMatch: etag, idempotencyKey: randomUUID() }));
        assert.equal((await retry.json()).state, 'server_invalidation_unconfirmed');
    } finally { database.exec('DROP TRIGGER synthetic_revoke_audit_failure'); }
});

function renewedAgent(actor: string, templateRef: string) {
    const pairings = createAgentPairingStore(database);
    const registrations = createAgentRegistrationStore(database);
    const pairing = pairings.request('Synthetic renewed agent', ['visita.nota']);
    pairings.approve(pairing.request.id, pairing.request.code, templateRef, actor, generation, true);
    const polled = pairings.poll(pairing.request.id, pairing.claim);
    assert.ok('registrationCredential' in polled && polled.registrationCredential);
    registrations.renew(actor, generation, 'synthetic-unlock-' + randomUUID());
    const { token, mandateRef } = registrations.retrieve(polled.registrationCredential.token);
    const request = syntheticWebClientRequest('http://127.0.0.1/api/agent/v1/visits',
        { method: 'POST', headers: { authorization: 'Bearer ' + token } });
    const deposit = () => withAuthenticatedAgentTransaction(database, request, 'visita.nota', principal => principal.mandateRef);
    return { mandateRef, deposit, request };
}

for (const ending of ['inactivity', 'manual'] as const) test(`a mandate renewed at unlock ${ending === 'inactivity' ? 'survives' : 'ends with'} the ${ending} lock`, async () => {
    const { context, mandate, lock } = lockFixture('renewed-' + ending, ending);
    const agent = renewedAgent(context.session.userId, mandate.id);
    assert.equal(agent.deposit(), agent.mandateRef);
    assert.equal((await (await lock()).json()).state, 'server_invalidation_confirmed');
    assert.notEqual(resolve(context.session.id, context.controlId).status, 'active');
    if (ending === 'inactivity') assert.equal(agent.deposit(), agent.mandateRef);
    else assert.throws(agent.deposit, /AGENT_CHANNEL_DENIED/);
});

test('manual lock confirms retirement before pending Web and agent writes can resume', async () => {
    const { readTherapyStatusReceipt, executeTherapyStatusCommand, TherapyStatusCommandDenied } = await import('../therapy-status-command-service');
    const { context, mandate, lock } = lockFixture('pending-commands');
    const agent = renewedAgent(context.session.userId, mandate.id);
    const patientId = randomUUID(), therapyId = randomUUID();
    database.prepare('INSERT INTO patients(id,first_name,last_name,tax_code) VALUES (?,?,?,?)').run(patientId, 'Synthetic', 'Lock', randomUUID());
    database.prepare('INSERT INTO therapies(id,patient_id,status,version,drug_name,dosage,start_date) VALUES (?,?,?,?,?,?,?)')
        .run(therapyId, patientId, 'active', 1, 'ENC:synthetic', 'ENC:synthetic', 1);
    const command = { protocol: 'therapy.status.change.v1' as const, commandId: randomUUID(), expectedVersion: 1,
        archiveGeneration: generation, therapyId, patientId };
    assert.deepEqual(readTherapyStatusReceipt(context.session, command), { outcome: 'unknown' });
    assert.equal(agent.deposit(), agent.mandateRef);
    const before = () => ({
        therapy: database.prepare('SELECT status,version FROM therapies WHERE id=?').get(therapyId),
        receipt: database.prepare('SELECT command_id FROM therapy_status_commands WHERE command_id=?').all(command.commandId),
        audit: database.prepare('SELECT event_id FROM audit_events WHERE request_id=?').all(command.commandId),
    });
    const baseline = before();
    const response = await lock();
    assert.equal((await response.json()).state, 'server_invalidation_confirmed', 'completed manual retirement must be visible');
    assert.notEqual(resolve(context.session.id, context.controlId).status, 'active');
    for (const ref of [mandate.id, agent.mandateRef]) assert.ok(store.read(ref)?.revokedAt);
    assert.throws(() => executeTherapyStatusCommand(context.session, { ...command, target: 'suspended' }),
        error => error instanceof TherapyStatusCommandDenied && error.code === 'denied');
    assert.throws(() => withAuthenticatedAgentTransaction(database, agent.request, 'visita.nota', () => {
        assert.fail('revoked mandate reached the transaction callback');
    }), /AGENT_CHANNEL_DENIED/);
    assert.deepEqual(before(), baseline);
});
