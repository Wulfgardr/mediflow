import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { initializeSqliteSchema } from './sqlite-schema';
import { createAgentPairingStore } from './agent-pairing-store';
import { AgentMandateDenied, createAgentMandateStore } from './agent-mandate-store';
import { withdrawConsent } from './test-fixtures/agent-consent';
import { ApprovedAgentsChanged, createAgentRegistrationStore } from './agent-registration-store';
import { MANDATE_MAX_DURATION_MS, type AgentOperation } from './agent-mandate-contract';
import { desktopChannels, desktopOperations } from '../packages/aip/src/desktop-chat-channel';
import { readSqliteArchiveGeneration, rotateSqliteArchiveGeneration } from './archive-generation';

function fixture(requested: AgentOperation[] = ['visita.apri', 'visita.chiudi'],
    mandated: AgentOperation[] = ['visita.apri', 'visita.nota', 'visita.chiudi']) {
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
    const template = mandates.create({ id: randomUUID(), durationMs: 3600000, operations: mandated,
        provider: 'openai', allowsClinicalEgress: true, publicKey: 'B' + 'A'.repeat(86) + '=',
        wrappedPrivateKey: 'ENC:' + 'A'.repeat(16) + ':' + 'A'.repeat(64) }, actor, generation);
    const pairings = createAgentPairingStore(database, now);
    const registrations = createAgentRegistrationStore(database, now);
    const pairing = pairings.request('Synthetic agent', requested);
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
        extend: (ref: string, added: AgentOperation[]) => registrations.extend(id, actor, generation, ref, added),
        addable: () => registrations.list(actor)[0]?.addable,
        rewrite: (mandateRef: string, operations: string[]) =>
            database.prepare('UPDATE agent_mandates SET operations=? WHERE id=?').run(JSON.stringify(operations), mandateRef),
        written: () => ['agent_mandates', 'agent_unlock_grants', 'agent_registrations', 'agent_pairing_requests', 'audit_events']
            .map(table => database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()),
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
        const issued = f.mandates.read(first.mandateRef);
        assert.deepEqual([issued?.provider, issued?.allowsClinicalEgress, issued?.publicKey, issued?.wrappedPrivateKey],
            [f.template.provider, f.template.allowsClinicalEgress, f.template.publicKey, f.template.wrappedPrivateKey]);
        const audit = f.database.prepare(`SELECT actor_ref,proposer_ref,mandate_ref,source_surface,model_provider,redacted_metadata
            FROM audit_events WHERE event_type='agent.mandate.renewed'`).all();
        assert.deepEqual(audit, [{ actor_ref: f.actor, proposer_ref: f.id, mandate_ref: first.mandateRef, source_surface: 'web',
            model_provider: 'openai', redacted_metadata: null }]);
        assert.deepEqual(f.registrations.list(f.actor), [{ id: f.id, name: 'Synthetic agent', templateRef: f.template.id, revokedAt: null, consented: true, lastRenewalAt: f.now(), expiresAt: f.now() + 86400000,
            addable: ['visita.proponi.controllo', 'visita.proponi.allergia'] }]);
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

test('il medico aggiunge un permesso allo stesso agente, che lo conserva dopo il blocco e i rinnovi', () => {
    const f = fixture();
    try {
        const long = f.register();
        f.renew('sblocco');
        const before = f.retrieve(long);
        const registered = f.database.prepare('SELECT id,template_ref,token_hash FROM agent_registrations');
        const requested = f.database.prepare('SELECT * FROM agent_pairing_requests');
        const agent = registered.get(), request = requested.get();
        f.advance(1);
        f.extend('gesto', ['visita.proponi.allergia']);
        const after = f.retrieve(long);
        assert.equal(after.agentRef, before.agentRef);
        assert.deepEqual([registered.get(), requested.get()], [agent, request]);
        assert.equal(after.expiresAt - after.issuedAt, MANDATE_MAX_DURATION_MS);
        assert.equal(after.issuedAt, f.now());
        assert.equal(f.principal(before.token), null);
        const granted = ['visita.apri', 'visita.chiudi', 'visita.proponi.allergia'];
        assert.deepEqual(f.principal(after.token)?.operations, granted);
        const mandate = f.mandates.read(after.mandateRef);
        assert.deepEqual([mandate?.provider, mandate?.allowsClinicalEgress, mandate?.publicKey, mandate?.wrappedPrivateKey],
            [f.template.provider, f.template.allowsClinicalEgress, f.template.publicKey, f.template.wrappedPrivateKey]);
        assert.deepEqual(f.mandates.read(before.mandateRef)?.operations, ['visita.apri', 'visita.chiudi']);
        assert.deepEqual(f.database.prepare(`SELECT event_type,actor_ref,proposer_ref,mandate_ref,model_provider,redacted_metadata FROM audit_events
            WHERE occurred_at=? ORDER BY rowid`).all(f.now()), [
            { event_type: 'agent.mandate.created', actor_ref: f.actor, proposer_ref: null, mandate_ref: null, model_provider: null, redacted_metadata: null },
            { event_type: 'agent.mandate.renewed', actor_ref: f.actor, proposer_ref: f.id, mandate_ref: after.mandateRef, model_provider: 'openai',
                redacted_metadata: '{"flags":["operation:visita.proponi.allergia"]}' },
        ]);
        assert.deepEqual(f.addable(), ['visita.proponi.controllo']);
        f.mandates.revokeAll(f.actor, f.generation);
        assert.equal(f.principal(after.token), null);
        assert.deepEqual(f.addable(), ['visita.proponi.controllo']);
        f.advance(1);
        f.renew('nuovo-sblocco');
        assert.deepEqual(f.principal(f.retrieve(long).token)?.operations, granted);
        assert.equal(f.database.prepare('SELECT redacted_metadata FROM audit_events ORDER BY rowid DESC').pluck().get(),
            '{"flags":["operation:visita.proponi.allergia"]}');
        assert.deepEqual(f.addable(), ['visita.proponi.controllo']);
    } finally { f.database.close(); }
});

test('«Rinnova ora» conserva i permessi aggiunti dopo il collegamento', () => {
    const f = fixture();
    try {
        const long = f.register();
        f.extend('gesto', ['visita.proponi.allergia']);
        const before = f.retrieve(long).mandateRef;
        f.mandates.revokeAll(f.actor, f.generation);
        f.extend('rinnovo', []);
        const after = f.retrieve(long);
        assert.notEqual(after.mandateRef, before);
        assert.deepEqual(f.principal(after.token)?.operations, ['visita.apri', 'visita.chiudi', 'visita.proponi.allergia']);
        assert.deepEqual(f.addable(), ['visita.proponi.controllo']);
    } finally { f.database.close(); }
});

test('un vecchio collegamento senza consenso non si rinnova a mano e non riceve permessi, ma si può revocare', () => {
    const f = fixture();
    try {
        f.register();
        withdrawConsent(f.database, f.template.id);
        const before = f.written();
        for (const added of [[], ['visita.proponi.allergia']] satisfies AgentOperation[][]) {
            assert.throws(() => f.extend('gesto', added), /AGENT_MANDATE_DENIED/u);
            assert.deepEqual(f.written(), before);
        }
        const listed = () => f.registrations.list(f.actor).map(({ consented, addable, revokedAt }) => ({ consented, addable, revokedAt }));
        assert.deepEqual(listed(), [{ consented: false, addable: [], revokedAt: null }]);
        f.revoke();
        assert.deepEqual(listed(), [{ consented: false, addable: [], revokedAt: f.now() }]);
    } finally { f.database.close(); }
});

test('un orologio che torna indietro o salta avanti non toglie un permesso già autorizzato', () => {
    const f = fixture();
    try {
        const long = f.register();
        f.extend('gesto', ['visita.proponi.allergia']);
        const granted = ['visita.apri', 'visita.chiudi', 'visita.proponi.allergia'];
        for (const [index, step] of [-60_000, 60_000, -1, 86_400_000, -86_400_000].entries()) {
            f.advance(step);
            f.renew('sblocco-' + index);
            assert.deepEqual(f.principal(f.retrieve(long).token)?.operations, granted);
            assert.deepEqual(f.addable(), ['visita.proponi.controllo']);
        }
    } finally { f.database.close(); }
});

test('due invii dello stesso elenco e uno sblocco in ritardo lasciano un solo agente con il permesso', () => {
    const f = fixture();
    try {
        const long = f.register();
        f.extend('prima-finestra', ['visita.proponi.controllo', 'visita.proponi.allergia']);
        const once = f.written();
        f.extend('seconda-finestra', ['visita.proponi.controllo', 'visita.proponi.allergia']);
        assert.deepEqual(f.written(), once);
        f.renew('sblocco-in-ritardo');
        assert.deepEqual(f.principal(f.retrieve(long).token)?.operations,
            ['visita.apri', 'visita.chiudi', 'visita.proponi.controllo', 'visita.proponi.allergia']);
        assert.deepEqual(f.addable(), []);
        assert.equal(f.registrations.list(f.actor).length, 1);
    } finally { f.database.close(); }
});

test('una richiesta di permessi fuori elenco, di un altro medico o dopo la revoca non scrive nulla', () => {
    const f = fixture();
    try {
        f.register();
        f.renew('sblocco');
        const before = f.written();
        const refused = (id: string, actor: string, generation: string, added: AgentOperation[]) => {
            assert.throws(() => f.registrations.extend(id, actor, generation, 'gesto', added), /AGENT_MANDATE_DENIED/u);
            assert.deepEqual(f.written(), before);
        };
        const allergy: AgentOperation[] = ['visita.proponi.allergia'];
        for (const scope of ['chat.claude', 'chat.codex', 'visita.nota', 'visita.proponi.terapia'] as const) {
            refused(f.id, f.actor, f.generation, [scope]);
            refused(f.id, f.actor, f.generation, [...allergy, scope]);
        }
        refused(f.id, 'altro-medico', f.generation, allergy);
        refused(f.id, f.actor, 'altra-generazione', allergy);
        refused(randomUUID(), f.actor, f.generation, allergy);
        const lock = f.database.prepare('UPDATE users SET locked_until=?');
        lock.run(f.now() / 1000 + 500);
        refused(f.id, f.actor, f.generation, allergy);
        lock.run(null);
        f.database.exec(`CREATE TRIGGER synthetic_extension_fault BEFORE INSERT ON audit_events
            WHEN NEW.event_type='agent.mandate.renewed' BEGIN SELECT RAISE(ABORT,'SYNTHETIC_EXTENSION_FAULT'); END`);
        assert.throws(() => f.extend('gesto', allergy), /SYNTHETIC_EXTENSION_FAULT/u);
        assert.deepEqual(f.written(), before);
        f.database.exec('DROP TRIGGER synthetic_extension_fault');
        f.revoke();
        assert.deepEqual(f.addable(), []);
        const revoked = f.written();
        assert.throws(() => f.extend('gesto', allergy), /AGENT_MANDATE_DENIED/u);
        assert.deepEqual(f.written(), revoked);
    } finally { f.database.close(); }
});

for (const channel of desktopChannels) for (const [name, operations] of [
    ['completa', [...desktopOperations(channel)]], ['parziale', [channel.scope, 'visita.apri']],
] satisfies [string, AgentOperation[]][]) test(`una chat ${channel.label} ${name} non riceve permessi nuovi`, () => {
    const f = fixture(['visita.apri']);
    try {
        const pairing = createAgentPairingStore(f.database, f.now);
        const { request } = pairing.request('Synthetic chat', operations);
        const mandate = f.mandates.create({ id: randomUUID(), operations, durationMs: 60_000, provider: channel.recipient.provider,
            allowsClinicalEgress: true, publicKey: f.template.publicKey, wrappedPrivateKey: f.template.wrappedPrivateKey }, f.actor, f.generation);
        pairing.approve(request.id, request.code, mandate.id, f.actor, f.generation, true);
        assert.deepEqual(f.registrations.list(f.actor)[0]?.addable, []);
        const before = f.written();
        for (const added of ['visita.proponi.allergia', 'visita.allega'] as const)
            assert.throws(() => f.registrations.extend(request.id, f.actor, f.generation, 'gesto', [added]), /AGENT_MANDATE_DENIED/u);
        assert.deepEqual(f.written(), before);
    } finally { f.database.close(); }
});

test('un canale delle chat comparso nel mandato corrente non arriva mai a un agente per le visite', () => {
    for (const scope of ['chat.claude', 'chat.codex']) {
        const f = fixture();
        try {
            const long = f.register();
            f.extend('gesto', ['visita.proponi.allergia']);
            const issued = f.retrieve(long);
            f.rewrite(issued.mandateRef, ['visita.apri', 'visita.chiudi', 'visita.proponi.allergia', scope]);
            assert.equal(f.principal(issued.token), null);
            assert.throws(() => f.retrieve(long), /AGENT_MANDATE_DENIED/u);
            f.renew('sblocco');
            assert.deepEqual(f.principal(f.retrieve(long).token)?.operations, ['visita.apri', 'visita.chiudi', 'visita.proponi.allergia']);
        } finally { f.database.close(); }
    }
});

test('un permesso sconosciuto o mai richiesto nel mandato corrente viene ignorato e gli altri restano', () => {
    const f = fixture();
    try {
        const long = f.register();
        f.extend('gesto', ['visita.proponi.allergia']);
        const issued = f.retrieve(long);
        f.rewrite(issued.mandateRef, ['visita.apri', 'visita.chiudi', 'visita.nota', 'visita.proponi.allergia', 'visita.proponi.futuro']);
        const granted = ['visita.apri', 'visita.chiudi', 'visita.proponi.allergia'];
        assert.deepEqual(f.principal(f.retrieve(long).token)?.operations, granted);
        f.renew('sblocco');
        const renewed = f.retrieve(long);
        assert.deepEqual(f.principal(renewed.token)?.operations, granted);
        assert.deepEqual(f.mandates.read(renewed.mandateRef)?.operations, granted);
    } finally { f.database.close(); }
});

test('un permesso comparso nel mandato senza il gesto del medico su quell’agente non vale e non passa al rinnovo', () => {
    const f = fixture();
    try {
        const long = f.register();
        const requested = ['visita.apri', 'visita.chiudi'], all = [...requested, 'visita.proponi.controllo', 'visita.proponi.allergia'];
        f.renew('sblocco');
        const before = f.retrieve(long).mandateRef;
        const inert = (ref: string, granted: string[]) => {
            f.rewrite(f.retrieve(long).mandateRef, all);
            assert.deepEqual(f.principal(f.retrieve(long).token)?.operations, granted);
            f.advance(1);
            f.renew(ref);
            assert.deepEqual(f.mandates.read(f.retrieve(long).mandateRef)?.operations, granted);
        };
        inert('dopo-la-manomissione', requested);
        assert.deepEqual(f.addable(), ['visita.proponi.controllo', 'visita.proponi.allergia']);
        const event = f.database.prepare(`INSERT INTO audit_events(event_id,schema_version,event_type,occurred_at,outcome,actor_type,actor_ref,
            subject_type,subject_ref,source_surface,proposer_ref,mandate_ref,redacted_metadata,created_at)
            VALUES (?,1,?,?,?,'user',?,'agent_operation',?,?,?,?,'{"flags":["operation:visita.proponi.allergia"]}',1)`);
        const renewed = 'agent.mandate.renewed';
        const current = f.retrieve(long).mandateRef;
        for (const [type, outcome, actor, agent, surface, proposer, mandate] of [
            [renewed, 'success', f.actor, 'altro-agente', 'web', f.id, current], [renewed, 'success', f.actor, f.id, 'web', 'altro-agente', current],
            [renewed, 'success', 'altro-medico', f.id, 'web', f.id, current], [renewed, 'failure', f.actor, f.id, 'web', f.id, current],
            [renewed, 'success', f.actor, f.id, 'agent', f.id, current], ['agent.client.registered', 'success', f.actor, f.id, 'web', f.id, current],
            [renewed, 'success', f.actor, f.id, 'web', f.id, f.template.id], [renewed, 'success', f.actor, f.id, 'web', f.id, null],
        ] as const) event.run(randomUUID(), type, f.now(), outcome, actor, agent, surface, proposer, mandate);
        inert('dopo-gli-eventi-estranei', requested);
        f.advance(1);
        f.extend('gesto', ['visita.proponi.allergia']);
        inert('dopo-il-gesto', [...requested, 'visita.proponi.allergia']);
        f.rewrite(before, all);
        const old = f.mandates.read(before)!;
        assert.deepEqual(f.registrations.operationsUnder(f.id, ['visita.apri', 'visita.chiudi'], old), requested);
        const latest = f.retrieve(long).mandateRef;
        f.rewrite(latest, requested);
        assert.deepEqual(f.registrations.operationsUnder(f.id, ['visita.apri', 'visita.chiudi'], f.mandates.read(latest)!), requested);
    } finally { f.database.close(); }
});

test('la richiesta accetta solo permessi nati dopo il collegamento, anche insieme a uno già aggiunto', () => {
    const f = fixture(['visita.apri', 'visita.nota', 'visita.chiudi']);
    try {
        f.register();
        f.extend('gesto', ['visita.proponi.allergia']);
        const before = f.written();
        for (const added of [['visita.nota'], ['visita.nota', 'visita.proponi.controllo'], ['visita.proponi.allergia', 'visita.nota']] satisfies AgentOperation[][]) {
            assert.throws(() => f.extend('altro-gesto', added), /AGENT_MANDATE_DENIED/u);
            assert.deepEqual(f.written(), before);
        }
        f.extend('gesto-ripetuto', ['visita.proponi.allergia']);
        assert.deepEqual(f.written(), before);
        f.extend('gesto-nuovo', ['visita.proponi.allergia', 'visita.proponi.controllo']);
        assert.deepEqual(f.addable(), []);
    } finally { f.database.close(); }
});

test('un mandato modello con permessi mai richiesti non li concede: restano da autorizzare', () => {
    const f = fixture(['visita.apri', 'visita.chiudi'], ['visita.apri', 'visita.nota', 'visita.chiudi', 'visita.proponi.allergia']);
    try {
        const long = f.register();
        assert.deepEqual(f.addable(), ['visita.proponi.controllo', 'visita.proponi.allergia']);
        f.renew('sblocco');
        assert.deepEqual(f.principal(f.retrieve(long).token)?.operations, ['visita.apri', 'visita.chiudi']);
        assert.deepEqual(f.addable(), ['visita.proponi.controllo', 'visita.proponi.allergia']);
    } finally { f.database.close(); }
});

test('il gesto preparato prima del ripristino dell’archivio non vale sull’archivio nuovo', () => {
    const f = fixture();
    try {
        f.register();
        f.renew('sblocco');
        f.database.transaction(() => rotateSqliteArchiveGeneration(f.database)).immediate();
        const before = f.written();
        assert.throws(() => f.extend('gesto', ['visita.proponi.allergia']), /AGENT_MANDATE_DENIED/u);
        assert.deepEqual(f.written(), before);
        assert.deepEqual(f.registrations.list(f.actor), []);
    } finally { f.database.close(); }
});

function mandateWithApps() {
    const f = fixture(), pairings = createAgentPairingStore(f.database, f.now);
    const link = (mandateRef: string, name: string) => {
        const { request, claim } = pairings.request(name, ['visita.apri', 'visita.chiudi']);
        pairings.approve(request.id, request.code, mandateRef, f.actor, f.generation, true);
        const response = pairings.poll(request.id, claim);
        assert.ok('registrationCredential' in response && response.registrationCredential);
        return { id: request.id, token: response.registrationCredential.token };
    };
    const { publicKey, wrappedPrivateKey, operations, provider, allowsClinicalEgress } = f.template;
    const separate = f.mandates.create({ id: randomUUID(), durationMs: 3600000, operations, provider, allowsClinicalEgress, publicKey, wrappedPrivateKey }, f.actor, f.generation);
    const apps = { first: { id: f.id, token: f.register() }, second: link(f.template.id, 'Synthetic second'), closed: link(f.template.id, 'Synthetic closed'), other: link(separate.id, 'Synthetic other') };
    f.renew('sblocco');
    f.registrations.revoke(apps.closed.id, f.actor, f.generation);
    f.advance(1);
    const works = ({ token }: { token: string }) => {
        try { return f.principal(f.retrieve(token).token) !== null; } catch (error) { if (error instanceof AgentMandateDenied) return false; throw error; }
    };
    return { ...f, ...apps, works, clients: () => f.database.prepare('SELECT id,template_ref,revoked_at FROM agent_registrations ORDER BY rowid').all(),
        revokeMandate: (confirmed: string[], actor = f.actor, generation = f.generation) => f.registrations.revokeMandate(f.template.id, actor, generation, confirmed) };
}

test('revocare un mandato ferma tutte le app che ha approvato e non tocca le altre, anche ripetendo la revoca', () => {
    const f = mandateWithApps();
    try {
        assert.deepEqual([f.first, f.second, f.closed, f.other].map(f.works), [true, true, false, true]);
        const closedAt = f.now() - 1, bearer = f.retrieve(f.first.token).token;
        f.revokeMandate([f.first.id, f.second.id]);
        assert.equal(f.principal(bearer), null);
        assert.deepEqual([f.first, f.second, f.closed, f.other].map(f.works), [false, false, false, true]);
        assert.deepEqual(new Map(f.registrations.list(f.actor).map(app => [app.id, app.revokedAt])),
            new Map([[f.first.id, f.now()], [f.second.id, f.now()], [f.closed.id, closedAt], [f.other.id, null]]));
        assert.equal(f.mandates.read(f.template.id)?.revokedAt, f.now());
        assert.deepEqual(f.database.prepare("SELECT subject_ref FROM audit_events WHERE event_type='agent.client.revoked' AND occurred_at=? ORDER BY subject_ref").pluck().all(f.now()),
            [f.first.id, f.second.id].sort());
        const done = f.written();
        f.advance(1);
        f.revokeMandate([f.first.id, f.second.id]);
        assert.deepEqual(f.written(), done);
        f.renew('sblocco-successivo');
        for (const app of [f.first, f.second]) {
            assert.equal(f.works(app), false);
            assert.throws(() => f.registrations.extend(app.id, f.actor, f.generation, 'rinnovo'), /AGENT_MANDATE_DENIED/u);
        }
        assert.equal(f.works(f.other), true);
    } finally { f.database.close(); }
});

test('una revoca del mandato rifiutata o interrotta a metà lascia mandato e app com’erano', () => {
    const f = mandateWithApps();
    try {
        const before = f.written(), both = [f.first.id, f.second.id];
        for (const confirmed of [[], [f.first.id], [f.first.id, f.other.id]]) {
            assert.throws(() => f.revokeMandate(confirmed), ApprovedAgentsChanged);
            assert.deepEqual(f.written(), before);
        }
        assert.throws(() => f.revokeMandate(both, 'altro-medico'), /AGENT_MANDATE_DENIED/u);
        assert.throws(() => f.revokeMandate(both, f.actor, 'altra-generazione'));
        f.database.exec(`CREATE TRIGGER synthetic_revoke_fault BEFORE INSERT ON audit_events
            WHEN NEW.event_type='agent.client.revoked' AND NEW.subject_ref='${f.second.id}' BEGIN SELECT RAISE(ABORT,'SYNTHETIC_REVOKE_FAULT'); END`);
        assert.throws(() => f.revokeMandate(both), /SYNTHETIC_REVOKE_FAULT/u);
        assert.deepEqual(f.written(), before);
        f.database.exec('DROP TRIGGER synthetic_revoke_fault');
        assert.deepEqual([f.first, f.second, f.other].map(f.works), [true, true, true]);
        f.revokeMandate(both);
        assert.deepEqual([f.first, f.second, f.other].map(f.works), [false, false, true]);
    } finally { f.database.close(); }
});

test('«Blocca» revoca il mandato ma non le app; la revoca confermata dopo il blocco le ferma', () => {
    const f = mandateWithApps();
    try {
        const linked = f.clients();
        f.mandates.revokeAll(f.actor, f.generation);
        assert.deepEqual(f.clients(), linked);
        f.renew('dopo-il-blocco');
        assert.deepEqual([f.first, f.second, f.other].map(f.works), [true, true, true]);
        f.advance(1);
        f.revokeMandate([f.first.id, f.second.id]);
        assert.deepEqual([f.first, f.second, f.other].map(f.works), [false, false, true]);
    } finally { f.database.close(); }
});
