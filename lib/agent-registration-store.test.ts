import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { initializeSqliteSchema } from './sqlite-schema';
import { createAgentPairingStore } from './agent-pairing-store';
import { createAgentMandateStore } from './agent-mandate-store';
import { createAgentRegistrationStore } from './agent-registration-store';
import { MANDATE_MAX_DURATION_MS } from './agent-mandate-contract';
import { readSqliteArchiveGeneration, rotateSqliteArchiveGeneration } from './archive-generation';

function fixture() {
    const database = new Database(':memory:');
    database.pragma('foreign_keys=ON');
    initializeSqliteSchema(database);
    const actor = 'synthetic-doctor';
    database.prepare('INSERT INTO users(id,username,role,password_hash,encrypted_master_key,salt) VALUES (?,?,?,?,?,?)')
        .run(actor, actor, 'admin', 'synthetic', 'synthetic', 'synthetic');
    const generation = readSqliteArchiveGeneration(database);
    let time = 1900000000000;
    const now = () => time;
    const mandates = createAgentMandateStore(database, now);
    const template = mandates.create({ id: randomUUID(), durationMs: 3600000, operations: ['visita.apri', 'visita.nota', 'visita.chiudi'],
        provider: 'openai', allowsClinicalEgress: true, publicKey: 'B' + 'A'.repeat(86) + '=',
        wrappedPrivateKey: 'ENC:' + 'A'.repeat(16) + ':' + 'A'.repeat(64) }, actor, generation);
    const pairings = createAgentPairingStore(database, now);
    const registrations = createAgentRegistrationStore(database, now);
    const pairing = pairings.request('Synthetic agent', ['visita.apri', 'visita.chiudi']);
    const id = pairing.request.id;
    return { database, actor, generation, template, mandates, registrations, id, now,
        advance: (ms: number) => { time += ms; },
        renew: (ref: string) => registrations.renew(actor, generation, ref),
        revoke: () => registrations.revoke(id, actor, generation),
        poll: () => pairings.poll(id, pairing.claim),
        register: () => {
            pairings.approve(id, pairing.request.code, template.id, actor, generation, true);
            const response = pairings.poll(id, pairing.claim);
            assert.ok('registrationCredential' in response && response.registrationCredential);
            assert.equal(response.credential, null);
            return response.registrationCredential.token;
        },
        retrieve: (token: string) => registrations.retrieve(token),
        principal: (token: string) => database.transaction(() => registrations.principal(token)).immediate(),
    };
}

test('only a registered agent retrieves current unlock authority, once per unlock, with original policy and provenance', () => {
    const f = fixture();
    try {
        assert.equal(f.poll().credential, null);
        f.renew('unlock-a');
        assert.equal(f.database.prepare('SELECT count(*) FROM agent_unlock_grants').pluck().get(), 0);
        const long = f.register();
        assert.throws(() => f.retrieve(long), /AGENT_MANDATE_DENIED/u);
        f.renew('unlock-a');
        const first = f.retrieve(long);
        f.renew('unlock-a');
        assert.deepEqual(f.retrieve(long), first);
        assert.equal(first.expiresAt - first.issuedAt, MANDATE_MAX_DURATION_MS);
        assert.notEqual(first.mandateRef, f.template.id);
        assert.equal(f.principal(long), null);
        assert.deepEqual(f.principal(first.token)?.operations, ['visita.apri', 'visita.chiudi']);
        assert.equal(f.principal(first.token)?.allowsClinicalEgress, true);
        assert.equal(f.mandates.read(first.mandateRef)?.wrappedPrivateKey, f.template.wrappedPrivateKey);
        const audit = f.database.prepare(`SELECT actor_ref,proposer_ref,mandate_ref,source_surface,model_provider
            FROM audit_events WHERE event_type='agent.mandate.renewed'`).all();
        assert.deepEqual(audit, [{ actor_ref: f.actor, proposer_ref: f.id, mandate_ref: first.mandateRef, source_surface: 'web', model_provider: 'openai' }]);
        assert.deepEqual(f.registrations.list(f.actor), [{ id: f.id, name: 'Synthetic agent', revokedAt: null, lastRenewalAt: f.now(),
            currentMandate: { provider: 'openai', allowsClinicalEgress: true, expiresAt: first.expiresAt, revokedAt: null } }]);
        assert.equal(f.registrations.listOneOffMandates(f.actor).some(mandate => mandate.id === first.mandateRef), false);
        for (const secret of [long, first.token]) assert.equal(f.database.serialize().includes(Buffer.from(secret)), false);
    } finally { f.database.close(); }
});

for (const cause of ['lock', 'expiry', 'account-lockout', 'revocation', 'replacement', 'renewal'] as const) test(`deposit authority cannot be reused after ${cause}`, () => {
    const f = fixture();
    try {
        const long = f.register();
        f.renew('unlock-a');
        const first = f.retrieve(long);
        assert.ok(f.principal(first.token));
        if (cause === 'lock') f.mandates.revokeAll(f.actor, f.generation);
        if (cause === 'expiry') f.advance(MANDATE_MAX_DURATION_MS);
        if (cause === 'account-lockout') f.database.prepare('UPDATE users SET locked_until=?').run(f.now() / 1000 + 500);
        if (cause === 'replacement') f.database.transaction(() => rotateSqliteArchiveGeneration(f.database)).immediate();
        if (cause === 'revocation') f.revoke();
        if (cause === 'renewal') {
            f.renew('unlock-b');
            assert.notEqual(f.retrieve(long).mandateRef, first.mandateRef);
        } else {
            assert.throws(() => f.retrieve(long), /AGENT_MANDATE_DENIED/u);
        }
        assert.equal(f.principal(first.token), null);
        if (cause === 'revocation' || cause === 'replacement') {
            if (cause === 'revocation') f.renew('unlock-b');
            assert.throws(() => f.retrieve(long), /AGENT_MANDATE_DENIED/u);
        }
    } finally { f.database.close(); }
});

test('la vista Intelligenza espone solo ambiti e scadenze, anche dopo rinnovi e revoche', () => {
    const f = fixture();
    try {
        const read = () => f.registrations.permissions(f.actor, f.generation);
        const direct = { provider: 'openai', operations: f.template.operations, allowsClinicalEgress: true, expiresAt: f.template.expiresAt, revokedAt: null };
        assert.deepEqual(read(), [direct]);
        assert.deepEqual(f.registrations.permissions('other', f.generation), []);
        assert.throws(() => f.registrations.permissions(f.actor, 'wrong'));
        f.register();
        f.renew('unlock-a');
        f.advance(1);
        f.renew('unlock-b');
        const latest = { ...direct, operations: ['visita.apri', 'visita.chiudi'], expiresAt: f.now() + MANDATE_MAX_DURATION_MS };
        assert.deepEqual(read(), [direct, latest]);
        f.advance(f.template.expiresAt - f.now());
        assert.deepEqual(read(), [latest]);
        f.revoke();
        assert.deepEqual(read(), []);
    } finally { f.database.close(); }
});

test('deposit authority outlives the Web session that confirmed it until the mandate expires', () => {
    const f = fixture();
    try {
        const long = f.register();
        f.renew('unlock-a');
        const first = f.retrieve(long);
        f.advance(MANDATE_MAX_DURATION_MS - 1);
        assert.equal(f.principal(first.token)?.mandateRef, first.mandateRef);
        assert.deepEqual(f.retrieve(long), first);
        f.advance(1);
        assert.equal(f.principal(first.token), null);
        assert.throws(() => f.retrieve(long), /AGENT_MANDATE_DENIED/u);
    } finally { f.database.close(); }
});

test('failure to audit the renewal rolls back the mandate and permits a retry', () => {
    const f = fixture();
    try {
        const long = f.register();
        f.database.exec(`CREATE TRIGGER synthetic_renewal_fault BEFORE INSERT ON audit_events
            WHEN NEW.event_type='agent.mandate.renewed' BEGIN SELECT RAISE(ABORT,'SYNTHETIC_RENEWAL_FAULT'); END`);
        assert.throws(() => f.renew('unlock-a'), /SYNTHETIC_RENEWAL_FAULT/u);
        assert.equal(f.database.prepare('SELECT count(*) FROM agent_mandates').pluck().get(), 1);
        assert.throws(() => f.retrieve(long), /AGENT_MANDATE_DENIED/u);
        f.database.exec('DROP TRIGGER synthetic_renewal_fault');
        f.renew('unlock-a');
        assert.ok(f.principal(f.retrieve(long).token));
    } finally { f.database.close(); }
});

test('la richiesta desktop non si abbina al fornitore sbagliato o senza autorizzazione esterna', () => {
    for (const [scope, provider, allows] of [
        ['chat.claude', 'openai', true], ['chat.codex', 'anthropic', true],
        ['chat.claude', 'anthropic', false], ['chat.codex', 'openai', false],
    ] as const) {
        const f = fixture();
        try {
            const pairing = createAgentPairingStore(f.database, f.now);
            const candidate = pairing.request('Synthetic app', [scope, 'visita.apri']);
            const access = f.mandates.create({ id: randomUUID(), operations: [scope, 'visita.apri'], durationMs: 60_000,
                provider, allowsClinicalEgress: allows, publicKey: f.template.publicKey, wrappedPrivateKey: f.template.wrappedPrivateKey }, f.actor, f.generation);
            assert.throws(() => pairing.approve(candidate.request.id, candidate.request.code, access.id, f.actor, f.generation), /AGENT_MANDATE_DENIED/u);
            assert.ok(pairing.pending().find(row => row.id === candidate.request.id));
        } finally { f.database.close(); }
    }
});

test('il mandato della chat non sostituisce il mandato di un agente per le visite', () => {
    const f = fixture();
    try {
        const pairing = createAgentPairingStore(f.database, f.now);
        const candidate = pairing.request('Synthetic visit agent', ['visita.apri', 'visita.nota']);
        const access = f.mandates.create({ id: randomUUID(), operations: ['chat.codex', 'visita.apri', 'visita.nota'], durationMs: 60_000,
            provider: 'openai', allowsClinicalEgress: true, publicKey: f.template.publicKey, wrappedPrivateKey: f.template.wrappedPrivateKey }, f.actor, f.generation);
        assert.throws(() => pairing.approve(candidate.request.id, candidate.request.code, access.id, f.actor, f.generation), /AGENT_MANDATE_DENIED/u);
    } finally { f.database.close(); }
});

test('un elenco di operazioni incoerente rende inutilizzabile anche un permesso rinnovato', () => {
    const f = fixture();
    try {
        const registration = f.register();
        f.renew('apertura');
        const issued = f.retrieve(registration);
        assert.ok(f.principal(issued.token));
        f.database.prepare('UPDATE agent_pairing_requests SET operations=? WHERE id=?')
            .run(JSON.stringify(['visita.apri', 'visita.apri']), f.id);
        assert.equal(f.principal(issued.token), null);
        assert.throws(() => f.retrieve(registration), /AGENT_MANDATE_DENIED/u);
        f.renew('riapertura');
        assert.equal(f.database.prepare('SELECT count(*) FROM agent_unlock_grants').pluck().get(), 1);
    } finally { f.database.close(); }
});

test('lo sblocco salta un abbinamento precedente incompatibile con il canale, senza rinnovare il permesso', () => {
    const f = fixture();
    try {
        const token = f.register();
        f.database.prepare('UPDATE agent_mandates SET operations=? WHERE id=?')
            .run(JSON.stringify([...f.template.operations, 'chat.claude']), f.template.id);
        f.renew('arrivo-da-versione-precedente');
        assert.equal(f.database.prepare('SELECT count(*) FROM agent_unlock_grants').pluck().get(), 0);
        assert.throws(() => f.retrieve(token), /AGENT_MANDATE_DENIED/u);
    } finally { f.database.close(); }
});
