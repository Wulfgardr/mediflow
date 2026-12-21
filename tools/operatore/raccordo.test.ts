import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateMasterKey, wrapMasterKeyVersioned } from '@/lib/security/security';
import { db, type Patient } from '@/lib/db';
import { generateMandateKeys } from '@/lib/agent-mandate-client';
import { DOSSIER_SCHEMA_VERSION } from '@/lib/domain/documents/dossier-import';
import { sealAgentItem } from '@/lib/agent-cassette-crypto';
import { syntheticTaxCode } from '@/lib/patient-identity.test-support.ts';
import { protocollo, raccordo, richiestaRaccordo, type Fonti } from './raccordo';
import { correlazioneAtteseDaVisita, statoVisita, type EsitoVisita } from './raccordo-visita';

const schema = protocollo;
function banco() {
    const birthDate = new Date('1980-01-01');
    const codes = { cf: syntheticTaxCode(0), stp: 'STP_TEST_0000171', eni: 'ENI_TEST_0001000', passport: 'DOC-3', other: 'SYN-4', none: '' };
    const rows: Patient[] = (['cf', 'stp', 'eni', 'passport', 'other', 'none'] as const).map(identifierType => ({
        identifierType, id: 'synthetic-' + identifierType, firstName: identifierType === 'cf' ? 'Aaa' : identifierType,
        lastName: 'Aaa', birthDate, taxCode: codes[identifierType], address: '', phone: '', version: 1, createdAt: birthDate, updatedAt: birthDate,
    }));
    const scope = { archive_generation: 'g1', site_id: 's1' };
    const source: Fonti = {
        actor: 'synthetic', key: new Uint8Array(32), revision: 'slot-a', archive_generation: 'g1',
        context: async () => ({ ...scope }), patients: async () => rows, patient: async id => rows.find(p => p.id === id),
        summary: async () => ({ care_flags: { adi: true }, allergies: [] }),
        documents: async () => ({ excluded: 1, rows: ['2025-12-31', '2026-01-01', '2026-01-31', '2026-02-01'].map((date, i) =>
            ({ date, id: String(i), sha256: String(i).repeat(64), kind: 'pdf', revision: 1 })) }),
        outcome: async () => { throw new Error('unavailable'); },
    };
    const run = (r: object) => raccordo(richiestaRaccordo.parse({ schema, ...r }), source);
    const resolve = (p: Patient) => run({ op: 'resolve', identity: { identifier_type: p.identifierType, identifier: p.taxCode,
        nome: p.firstName, cognome: p.lastName, nascita: '1980-01-01' } });
    return { rows, scope, source, run, resolve };
}

test('identificativi verificati e anagrafica esatta, rifiuto di omonimia e scheda non attiva', async () => {
    const { rows, resolve, run } = banco();
    const capabilities = await run({ op: 'capabilities' });
    assert.ok('identifier_types' in capabilities);
    assert.deepEqual(capabilities.identifier_types, rows.map(p => p.identifierType));
    for (const p of rows) {
        const result = await resolve(p);
        assert.ok('subject_ref' in result);
        assert.equal(result.identifier_type, p.identifierType);
        assert.match(result.subject_ref, /^sr_[a-f0-9]{64}$/u);
        assert.deepEqual(await resolve(p), result);
    }
    const none = rows[5];
    assert.ok(none);
    rows.push({ ...none, id: 'duplicate' });
    assert.deepEqual(await resolve(none), { schema, site_id: 's1', archive_generation: 'g1', status: 'ambiguous' });
    rows.pop();
    for (const change of [{ deletedAt: new Date() }, { isArchived: true }, { birthDate: new Date('1980-01-02') }]) {
        rows[5] = { ...none, ...change };
        assert.partialDeepStrictEqual(await resolve(none), { status: 'not_found' });
    }
});

test('sede e generazione ricontrollate prima di consegnare i dati, anche con scheda bloccata', async () => {
    for (const changed of ['site_id', 'archive_generation'] as const) {
        const { rows, source, scope, resolve } = banco();
        assert.ok(rows[1]);
        source.patient = async () => { scope[changed] = 'changed'; return rows[1]; };
        assert.deepEqual(await resolve(rows[1]), { schema, status: changed === 'site_id' ? 'site_changed' : 'archive_changed' });
    }
    const { source, rows, resolve } = banco();
    assert.ok(rows[0] && rows[1]);
    rows[0].firstName = '[LOCKED DATA]';
    assert.deepEqual(await resolve(rows[1]), { schema, status: 'locked' });
    source.context = async () => { throw new Error('locked'); };
    assert.deepEqual(await resolve(rows[1]), { schema, status: 'locked' });
});

test('cambio slot, periodo inclusivo, lista chiusa e nessuna modifica delle schede', async () => {
    const { run, source, resolve, rows } = banco();
    const before = structuredClone(rows);
    assert.ok(rows[2]);
    const found = await resolve(rows[2]);
    assert.ok('subject_ref' in found);
    const subject_ref = found.subject_ref;
    const summary = { op: 'summary', subject_ref, fields: ['care_flags'] };
    const documents = { op: 'documents', subject_ref, dal: '2026-01-01', al: '2026-01-31' };
    for (const revision of ['slot-a', 'slot-b']) {
        source.revision = revision;
        const s = await run(summary);
        assert.ok('summary' in s);
        assert.deepEqual(s.summary, { care_flags: { adi: true } });
        assert.equal(s.source_revision, revision);
        const d = await run(documents);
        assert.ok('documents' in d && d.period_applied);
        assert.deepEqual(d.documents.map(x => x.id), ['1', '2']);
        assert.equal(d.source_revision, revision);
        for (const input of [summary, documents]) {
            assert.partialDeepStrictEqual(await run({ ...input, expected_site_id: 's2' }), { status: 'site_changed' });
            assert.partialDeepStrictEqual(await run({ ...input, expected_archive_generation: 'g2' }), { status: 'archive_changed' });
        }
    }
    assert.throws(() => run({ ...summary, fields: ['notes'] }));
    assert.throws(() => run({ ...documents, al: '2025-01-01' }));
    assert.deepEqual(rows, before);
});

test('una decisione scartata non chiude la seconda attesa e non equivale allo scarto della visita', () => {
    const items: EsitoVisita['items'] = [
        { item_id: '1', kind: 'checkup', decision: 'applied', commitment_ref: 'a', corrected: false, decided_at: null },
        { item_id: '2', kind: 'note', decision: 'applied', commitment_ref: null, corrected: true, decided_at: null },
        { item_id: '3', kind: 'therapy', decision: 'discarded', commitment_ref: 'b', corrected: false, decided_at: null },
    ];
    assert.equal(statoVisita(items, false), 'decided');
    assert.equal(statoVisita(items, true), 'discarded');
    assert.equal(statoVisita(items.slice(0, 2), false), 'applied');
    assert.ok(items[0]);
    assert.equal(statoVisita([...items, { ...items[0], decision: 'pending' }], false), 'partial');
    const attese = [{ impegno_rif: 'a' }, { impegno_rif: 'b' }];
    assert.deepEqual(correlazioneAtteseDaVisita({ visit_id: 'v', state: 'decided', items }, attese),
        [{ impegno_rif: 'a', visit_id: 'v', item_ids: ['1'] }]);
});

test('il comando autenticato legge con GET e scrive solo login, audit e logout', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mf-raccordo-'));
    const archiveGeneration = crypto.randomUUID();
    const segreto = '123456';
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const master = await generateMasterKey();
    const encryptedMasterKey = await wrapMasterKeyVersioned(master, segreto, salt);
    const writes: string[] = [];
    const patient = banco().rows[0];
    assert.ok(patient);
    const visitId = crypto.randomUUID(), mandateRef = crypto.randomUUID(), agentRef = crypto.randomUUID();
    db.setKey(master);
    const keys = await generateMandateKeys().finally(() => db.setKey(null));
    const seal = (itemId: string, kind: 'note' | 'anchor', data: object) =>
        sealAgentItem(keys.publicKey, { mandateRef, visitId, itemId, kind }, new TextEncoder().encode(JSON.stringify(data)));
    const anchorCiphertext = JSON.stringify(await seal(visitId, 'anchor', { fiscalCode: patient.taxCode }));
    const appliedItemIds = [crypto.randomUUID(), crypto.randomUUID()], discardedItemIds = [crypto.randomUUID()];
    const items = await Promise.all([...appliedItemIds, ...discardedItemIds].map(async (id, index) => {
        const data = { impegno_rif: index === 0 ? 'a' : index === 1 ? null : 'b', content: 'synthetic-private' };
        return { id, kind: 'note', envelope: await seal(id, 'note', data), byteLength: Buffer.byteLength(JSON.stringify(data)), documentHash: null };
    }));
    const cassette = { ...keys, id: visitId, mandateRef, agentRef, actorRef: 'synthetic', archiveGeneration, modelProvider: 'local',
        allowsClinicalEgress: 0, anchorCiphertext, itemsCiphertext: JSON.stringify(items), status: 'closed', revision: 4, depositedAt: 1,
        modifiedAt: 2, appliedItemIds, discardedItemIds, correctedItemIds: [] };
    const attachments = ['2026-01-04', '2026-02-04', '2026-01-99'].map((value, i) => ({
        id: 'doc-' + i, patientId: patient.id, name: 'synthetic-private', currentness: { sourceRef: 'ref', revision: 2, freshnessEpoch: 1 },
        parseEvidenceArtifactSnapshot: JSON.stringify({ dossier: { schemaVersion: DOSSIER_SCHEMA_VERSION, importId: 'i',
            source: { sha256: 'a'.repeat(64), byteLength: 4, kind: 'pdf' }, documentDate: { value, source: 'text' },
            preservation: { state: 'verified', verifiedSourceRef: 'ref' }, extraction: {}, residualReview: {}, applied: [], facts: [], identity: {} } }),
    }));
    const server = createServer((req, res) => {
        const url = new URL(req.url ?? '', 'http://127.0.0.1').pathname;
        if (req.method !== 'GET') writes.push(url);
        const data: Record<string, unknown> = {
            '/api/auth/check': { status: 'ok', isSetup: true, hasSession: true, archiveGeneration, unlock: { credential: 'pin' } },
            '/api/auth/login': { id: 'synthetic', role: 'admin', encryptedMasterKey, salt: [...salt], archiveGeneration },
            '/api/system/revision': { revision: 'synthetic' },
            '/api/patients/create-context': { version: 1, ambulatoryId: 's', nonce: 'n', expiresAt: Date.now() + 30000 },
            '/api/patients': [patient], ['/api/patients/' + patient.id]: patient,
            '/api/attachments': attachments, '/api/agent-mandates/incoming': cassette,
            '/api/system/audit': req.url?.includes('agent.visit.decided') ? [{ subjectRef: visitId, requestId: 'item:decided',
                mandateRef, proposerRef: agentRef, sourceSurface: 'agent', occurredAt: new Date().toISOString() }] : [],
            '/api/auth/logout': {},
        };
        res.writeHead(Object.hasOwn(data, url) ? 200 : 404, { ETag: url === '/api/auth/login' ? '"login"' : '"synthetic"', 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data[url]));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        assert.ok(address && typeof address !== 'string');
        const origin = 'http://127.0.0.1:' + address.port;
        const run = async (input: object) => {
            const child = spawn(process.execPath, ['scripts/mediflow-operatore.mjs', 'raccordo', '--url', origin, '--credenziali-stdin'],
                { env: { ...process.env, MEDIFLOW_OPERATORE_STATO: dir } });
            let output = '', errors = '';
            child.stdout.on('data', chunk => { output += chunk; });
            child.stderr.on('data', chunk => { errors += chunk; });
            child.stdin.end(JSON.stringify({ segreto, paziente: { schema, ...input } }));
            const code = await new Promise(resolve => child.once('close', resolve));
            assert.equal(code, 0, output + errors);
            const result: unknown = JSON.parse(output);
            return result;
        };
        const found = await run({ op: 'resolve', identity: { nome: patient.firstName, cognome: patient.lastName, nascita: '1980-01-01', identifier_type: 'cf', identifier: patient.taxCode } });
        assert.ok(found && typeof found === 'object' && 'subject_ref' in found);
        const result = await run({ op: 'summary', subject_ref: found.subject_ref, fields: ['care_flags'] });
        assert.partialDeepStrictEqual(result, { summary: { care_flags: { adi: null } } });
        const docs = await run({ op: 'documents', subject_ref: found.subject_ref, dal: '2026-01-01', al: '2026-01-31' });
        assert.ok(docs && typeof docs === 'object' && 'documents' in docs);
        assert.deepEqual(docs.documents, [{ id: 'doc-0', date: '2026-01-04', kind: 'pdf', sha256: 'a'.repeat(64), revision: 2 }]);
        assert.partialDeepStrictEqual(docs, { excluded: 1, period_applied: true });
        const outcome = await run({ op: 'outcome', subject_ref: found.subject_ref, visit_id: visitId });
        assert.partialDeepStrictEqual(outcome, { state: 'decided', items: [
            { decision: 'applied', commitment_ref: 'a' }, { decision: 'applied', commitment_ref: null }, { decision: 'discarded', commitment_ref: 'b' },
        ] });
        assert.doesNotMatch(JSON.stringify(outcome), /synthetic-private/u);
        const allowed = ['/api/auth/login', '/api/system/audit', '/api/auth/logout'];
        assert.deepEqual(writes, [...allowed, ...allowed, ...allowed, ...allowed]);
    } finally {
        server.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
