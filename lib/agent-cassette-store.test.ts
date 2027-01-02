import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { agentCassetteFixture } from './test-fixtures/agent-cassette';
import { rotateSqliteArchiveGeneration } from './archive-generation';
import { agentCassetteReviewStatus, createAgentCassetteStore, readAgentCassette } from './agent-cassette-store';
import { pendingAgentVisitCount, readAgentCassetteIndex } from './agent-cassette-queue';
import { auditReadPlans } from './test-fixtures/audit-read-plans';
import { createAgentRegistrationStore } from './agent-registration-store';
import type { AgentPrincipal } from './agent-pairing-store';
import type { AgentCassetteItem } from './agent-cassette-contract';

test('a cassette durably separates anchor, encrypted items and metadata, retries without duplicate writes and closes once', async () => {
    const f = await agentCassetteFixture();
    try {
        const open = f.run(() => f.store.open(f.principal, f.visitId, f.anchor)); assert.equal(open.revision, 1);
        assert.deepEqual(f.run(() => f.store.open(f.principal, f.visitId, f.anchor)), open);
        const added = f.run(() => f.store.add(f.principal, f.visitId, 1, f.item)); assert.equal(added.revision, 2);
        assert.deepEqual(f.run(() => createAgentCassetteStore(f.database, () => f.mandate.createdAt + 1).add(f.principal, f.visitId, 1, f.item)), added);
        const closed = f.run(() => f.store.close(f.principal, f.visitId, 2)); assert.equal(closed.status, 'closed'); assert.equal(closed.revision, 3);
        assert.deepEqual(f.run(() => f.store.close(f.principal, f.visitId, 2)), closed);
        assert.equal(f.rows().length, 1); assert.equal(f.rows()[0]!.wrappedPrivateKey, f.mandate.wrappedPrivateKey);
        assert.ok(!f.database.serialize().includes(Buffer.from(f.sentinel)));
        assert.ok(!f.database.serialize().includes(Buffer.from('SYNTHETIC_CF_6742')));
        assert.ok(!JSON.stringify(closed).includes(f.token)); assert.ok(!JSON.stringify(closed).includes(f.sentinel));
        const audit = f.database.prepare("SELECT actor_type,actor_ref,source_surface,proposer_ref,mandate_ref,model_provider FROM audit_events WHERE event_type LIKE 'agent.cassette.%' OR event_type='agent.item.deposited'").all();
        assert.equal(audit.length, 3);
        for (const row of audit) assert.deepEqual(row, { actor_type: 'user', actor_ref: f.actorRef, source_surface: 'agent', proposer_ref: f.principal.agentRef, mandate_ref: f.mandate.id, model_provider: 'local' });
    } finally { f.database.close(); }
});
for (const mutation of ['revoked', 'expired', 'archive', 'scope', 'actor', 'no-transaction'] as const) test(`${mutation} cannot deposit or audit a cassette`, async () => {
    const f = await agentCassetteFixture();
    try {
        if (mutation === 'revoked') f.mandates.revoke(f.mandate.id, f.actorRef, f.generation);
        if (mutation === 'expired') f.advance(43200000);
        if (mutation === 'archive') f.run(() => rotateSqliteArchiveGeneration(f.database));
        const principal = mutation === 'scope' ? { ...f.principal, operations: ['visita.nota' as const] } : mutation === 'actor' ? { ...f.principal, actorRef: 'other' } : f.principal;
        const action = () => f.store.open(principal, f.visitId, f.anchor);
        assert.throws(() => mutation === 'no-transaction' ? action() : f.run(action));
        assert.equal(f.rows().length, 0);
        assert.equal(f.database.prepare("SELECT count(*) FROM audit_events WHERE event_type='agent.cassette.opened'").pluck().get(), 0);
    } finally { f.database.close(); }
});
for (const stage of ['open', 'add', 'close'] as const) for (const failure of ['audit', 'ignored-write'] as const) test(`${stage} ${failure} leaves the cassette unchanged`, async () => {
    const f = await agentCassetteFixture();
    try {
        if (stage !== 'open') f.run(() => f.store.open(f.principal, f.visitId, f.anchor));
        if (stage === 'close') f.run(() => f.store.add(f.principal, f.visitId, 1, f.item));
        const before = f.rows(), count = f.database.prepare('SELECT count(*) FROM audit_events').pluck().get();
        if (failure === 'audit') f.database.exec("CREATE TRIGGER synthetic_cassette_audit_fault BEFORE INSERT ON audit_events WHEN NEW.source_surface='agent' BEGIN SELECT RAISE(ABORT,'SYNTHETIC_CASSETTE_AUDIT_FAULT'); END");
        else f.database.exec(`CREATE TRIGGER synthetic_cassette_ignored BEFORE ${stage === 'open' ? 'INSERT' : 'UPDATE'} ON agent_cassettes BEGIN SELECT RAISE(IGNORE); END`);
        assert.throws(() => f.run(() => stage === 'open' ? f.store.open(f.principal, f.visitId, f.anchor) : stage === 'add' ? f.store.add(f.principal, f.visitId, 1, f.item) : f.store.close(f.principal, f.visitId, 2)));
        assert.deepEqual(f.rows(), before); assert.equal(f.database.prepare('SELECT count(*) FROM audit_events').pluck().get(), count);
    } finally { f.database.close(); }
});
test('stale revision, changed retry, wrong proposer and plaintext metadata never change an existing cassette', async () => {
    const f = await agentCassetteFixture();
    try {
        f.run(() => f.store.open(f.principal, f.visitId, f.anchor)); const before = f.rows();
        for (const action of [() => f.store.add(f.principal, f.visitId, 9, f.item),
            () => f.store.add({ ...f.principal, agentRef: randomUUID() }, f.visitId, 1, f.item),
            () => f.store.add(f.principal, f.visitId, 1, { ...f.item, clinicalText: f.sentinel }),
            () => f.store.open(f.principal, f.visitId, { ...f.anchor, clinicalText: f.sentinel })]) assert.throws(() => f.run(action));
        assert.deepEqual(f.rows(), before);
        f.run(() => f.store.add(f.principal, f.visitId, 1, f.item));
        assert.throws(() => f.run(() => f.store.add(f.principal, f.visitId, 1, { ...f.item, byteLength: f.item.byteLength + 1 })));
        assert.equal(f.rows()[0]!.revision, 2);
    } finally { f.database.close(); }
});

test('queued deliveries conserve revision, deposited items and audit across close', async t => {
    const f = await agentCassetteFixture();
    t.after(() => f.database.close());
    const { sealAgentItemNode } = await import('../packages/agent-client/src/cassette-crypto');
    function note() {
        const id = randomUUID(), bytes = new TextEncoder().encode(JSON.stringify({ text: f.sentinel }));
        return { ...f.item, id, envelope: sealAgentItemNode(f.mandate.publicKey,
            { mandateRef: f.mandate.id, visitId: f.visitId, itemId: id, kind: 'note' }, bytes) };
    }
    const second = note(), late = note();
    const add = (revision: number, item: typeof f.item) => f.run(() => f.store.add(f.principal, f.visitId, revision, item));
    const close = (revision: number) => f.run(() => f.store.close(f.principal, f.visitId, revision));
    const snapshot = () => ({
        cassette: f.rows()[0]!,
        audit: f.database.prepare('SELECT * FROM audit_events WHERE subject_ref=? ORDER BY rowid').all(f.visitId),
    });
    f.run(() => f.store.open(f.principal, f.visitId, f.anchor));
    const first = add(1, f.item);
    assert.equal(first.revision, 2, 'one deposited item advances exactly one revision');
    const one = snapshot();
    assert.throws(() => add(1, second), /AGENT_CASSETTE_DENIED/);
    assert.deepEqual(add(1, f.item), first);
    assert.deepEqual(snapshot(), one);
    const two = add(2, second);
    assert.equal(two.revision, 3);
    const beforeClose = snapshot();
    assert.throws(() => close(2), /AGENT_CASSETTE_DENIED/);
    assert.deepEqual(snapshot(), beforeClose);
    const closed = close(3);
    assert.deepEqual([closed.status, closed.revision, closed.itemCount], ['closed', 4, 2]);
    const afterClose = snapshot();
    assert.deepEqual(JSON.parse(afterClose.cassette.itemsCiphertext), [f.item, second]);
    assert.equal(f.database.prepare("SELECT count(*) FROM audit_events WHERE subject_ref=? AND event_type='agent.item.deposited'").pluck().get(f.visitId), 2);
    for (const revision of [1, 3, 4]) assert.throws(() => add(revision, late), /AGENT_CASSETTE_DENIED/);
    assert.deepEqual(add(2, second), closed);
    assert.deepEqual(close(3), closed);
    assert.deepEqual(snapshot(), afterClose);
});

test('un permesso aggiunto vale per i depositi nuovi e non per quelli chiusi col mandato precedente', async t => {
    const f = await agentCassetteFixture(['visita.apri', 'visita.nota', 'visita.chiudi']);
    t.after(() => f.database.close());
    const { sealAgentItemNode } = await import('../packages/agent-client/src/cassette-crypto');
    const registrations = createAgentRegistrationStore(f.database, () => f.mandate.createdAt);
    const pair = f.pairings.request('Synthetic registered agent', ['visita.apri', 'visita.nota', 'visita.chiudi']);
    f.pairings.approve(pair.request.id, pair.request.code, f.mandate.id, f.actorRef, f.generation, true);
    const { token } = f.run(() => registrations.registrationCredential(pair.request.id, pair.claim)) ?? assert.fail();
    const current = () => f.run(() => registrations.principal(registrations.retrieve(token).token)) ?? assert.fail();
    const deposit = (principal: AgentPrincipal, kinds: AgentCassetteItem['kind'][]) => {
        const visitId = randomUUID();
        const seal = (itemId: string, kind: AgentCassetteItem['kind'] | 'anchor') => sealAgentItemNode(principal.publicKey,
            { mandateRef: principal.mandateRef, visitId, itemId, kind }, new TextEncoder().encode(f.sentinel));
        f.run(() => {
            f.store.open(principal, visitId, seal(visitId, 'anchor'));
            kinds.forEach((kind, index) => {
                const id = randomUUID();
                f.store.add(principal, visitId, index + 1, { id, kind, envelope: seal(id, kind), byteLength: f.sentinel.length, documentHash: null });
            });
            f.store.close(principal, visitId, kinds.length + 1);
        });
        return visitId;
    };
    const review = (id: string) => agentCassetteReviewStatus(f.database, readAgentCassette(f.database, id, f.actorRef) ?? assert.fail());

    registrations.renew(f.actorRef, f.generation, 'sblocco');
    const before = current();
    const closed = deposit(before, ['note']), relabelled = deposit(before, ['note']);
    assert.throws(() => deposit(before, ['allergy']), /AGENT_(?:MANDATE|CASSETTE)_DENIED/u);
    f.database.prepare(`UPDATE agent_cassettes SET items_ciphertext=replace(items_ciphertext,'"kind":"note"','"kind":"allergy"') WHERE id=?`).run(relabelled);
    assert.deepEqual([review(closed), review(relabelled)], [{}, { reviewBlock: 'deposit_unverified' }]);

    registrations.extend(pair.request.id, f.actorRef, f.generation, 'gesto', ['visita.proponi.allergia']);
    const after = current();
    assert.equal(after.agentRef, before.agentRef);
    assert.deepEqual([review(closed), review(relabelled)], [{}, { reviewBlock: 'deposit_unverified' }]);
    assert.deepEqual(review(deposit(after, ['note', 'allergy'])), {});
    assert.throws(() => deposit(after, ['checkup']), /AGENT_(?:MANDATE|CASSETTE)_DENIED/u);
});

test('un client senza rinnovo non riceve i permessi in più del suo mandato', async t => {
    const f = await agentCassetteFixture(['visita.apri', 'visita.chiudi', 'visita.proponi.allergia']);
    t.after(() => f.database.close());
    f.run(() => {
        f.store.open(f.principal, f.visitId, f.anchor);
        f.store.add(f.principal, f.visitId, 1, { ...f.item, kind: 'allergy' });
        f.store.close(f.principal, f.visitId, 2);
    });
    const review = () => agentCassetteReviewStatus(f.database, readAgentCassette(f.database, f.visitId, f.actorRef) ?? assert.fail());
    assert.deepEqual(review(), {});
    f.database.prepare('UPDATE agent_clients SET operations=?').run(JSON.stringify(['visita.apri', 'visita.chiudi']));
    assert.deepEqual(review(), { reviewBlock: 'deposit_unverified' });
});

test('la coda cerca i fatti della visita e non scorre il registro del medico', async () => {
    const f = await agentCassetteFixture();
    try {
        f.run(() => { f.store.open(f.principal, f.visitId, f.anchor); f.store.add(f.principal, f.visitId, 1, f.item); f.store.close(f.principal, f.visitId, 2); });
        const plans = await auditReadPlans(() => {
            readAgentCassetteIndex(f.database, f.actorRef, null); pendingAgentVisitCount(f.database, f.actorRef, f.generation, f.principal.agentRef);
            agentCassetteReviewStatus(f.database, readAgentCassette(f.database, f.visitId, f.actorRef)!);
            f.run(() => f.store.open(f.principal, randomUUID(), f.anchor, f.visitId));
        });
        assert.ok(plans.length >= 6);
        for (const plan of plans) assert.match(plan, /^SEARCH .*audit_events_(?:subject|type)_idx/u);
    } finally { f.database.close(); }
});
