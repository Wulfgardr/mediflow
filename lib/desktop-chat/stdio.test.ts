import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { installLoopbackIngress } from '../security/loopback-ingress.mjs';
import { openAgentItemNode } from '../../packages/agent-client/src/cassette-crypto';
import { readSqliteArchiveGeneration } from '../archive-generation';
import { createAgentMandateStore } from '../agent-mandate-store';
import { createAgentPairingStore } from '../agent-pairing-store';
import { issueSyntheticWebSessionContext, retireSyntheticWebSession } from '../security/web-auth-lifecycle-owner-test-fixture';
import { resolve } from '../security/web-auth-lifecycle-owner-adapter';
import { readDesktopSection } from './read-sections';
import { previewDesktopRequest, confirmDesktopRequest } from '../security/desktop-chat-owner-port';
import { PROPOSAL_OPERATIONS } from '../../packages/mcp/src/desktop-chat-proposal-tools';
import type { ClinicalProjection } from './release-contract';

const cli = fileURLToPath(new URL('../../scripts/desktop-chat-mcp-stdio.mjs', import.meta.url));
function stdio(t: TestContext, args: string[], env: NodeJS.ProcessEnv) {
    const child = spawn(process.execPath, [cli, 'stdio', ...args], { env, stdio: 'pipe' });
    const output: string[] = [];
    child.stderr.on('data', data => output.push(data.toString()));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let sequence = 0;
    async function send(method: string, params: unknown) {
        const id = ++sequence;
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        const result = await lines.next();
        assert.equal(result.done, false, output.join(''));
        output.push(result.value!);
        const frame = JSON.parse(result.value!);
        assert.equal(frame.id, id);
        return frame;
    }
    const exited = new Promise<void>(done => child.once('close', () => done()));
    t.after(async () => { child.stdin.end(); await exited; });
    const call = async (name: string, input: unknown) => (await send('tools/call', { name, arguments: input })).result;
    return { send, call, output, close: async () => { child.stdin.end(); await exited; }, notify() { child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'); } };
}

test('stdio pairs both recipients on loopback and deposits only approved patient facts', { timeout: 60000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'desktop chat '));
    process.env.MEDIFLOW_DATA_DIR = root;
    process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
    const env = { ...process.env, MEDIFLOW_DESKTOP_CREDENTIALS: join(root, 'host credentials') };
    const { openDbServer, dbServer } = await import('../db-server.ts');
    const database = openDbServer();
    const generation = readSqliteArchiveGeneration(database);
    const actor = 'synthetic-desktop-doctor', patientId = 'local-subject-sentinel', fiscalCode = 'RSSMRA80A01H501U';
    database.prepare('INSERT INTO users(id,username,role,password_hash,encrypted_master_key,salt) VALUES (?,?,?,?,?,?)')
        .run(actor, actor, 'admin', 'synthetic', 'synthetic', 'synthetic');
    database.prepare('INSERT INTO patients(id,tax_code,first_name,last_name,address) VALUES (?,?,?,?,?)')
        .run(patientId, fiscalCode, 'PrivateGiven', 'PrivateFamily', 'PrivateAddress');
    for (const [id, value] of [['one', '125'], ['two', '130']]) {
        database.prepare("INSERT INTO observations(id,patient_id,code_system,code,display,unit_system,unit_code,value,observed_at,notes) VALUES (?,?,'LOINC','8480-6','PrivateLabel','UCUM','mm[Hg]',?,unixepoch(),'PrivatePhoneCall')")
            .run(id, patientId, value);
    }
    const web = issueSyntheticWebSessionContext({ id: actor, username: actor, role: 'admin' }, 'desktop-stdio');
    const session = resolve(web.session.id, web.controlId);
    assert(session.status === 'active');
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = keys.publicKey.export({ format: 'jwk' });
    const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]).toString('base64');
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'der' });
    installLoopbackIngress();
    const pairing = await import('../../app/api/agent/v1/pairings/route.ts');
    const context = await import('../../app/api/agent/v1/context/route.ts');
    const desktop = await import('../../app/api/agent/v1/desktop-chat/route.ts');
    const api = createServer(async (req, res) => {
        const controller = new AbortController();
        res.on('close', () => controller.abort());
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const request = new Request('http://127.0.0.1' + req.url, { signal: controller.signal, headers: req.headers as Record<string, string>,
            method: req.method, body: req.method === 'POST' ? Buffer.concat(chunks).toString() : undefined });
        const response = req.url?.startsWith('/api/agent/v1/pairings') ? await pairing[req.method === 'POST' ? 'POST' : 'GET'](request)
            : req.url === '/api/agent/v1/context' ? await context.GET(request) : await desktop.POST(request);
        res.writeHead(response.status, Object.fromEntries(response.headers)); if (response.body) {
            const reader = response.body.getReader();
            for (let next = await reader.read(); !next.done; next = await reader.read()) res.write(next.value);
        }
        res.end();
    });
    await new Promise<void>(done => api.listen(0, '127.0.0.1', done));
    const address = api.address(); assert(address && typeof address === 'object');
    const origin = 'http://127.0.0.1:' + address.port;
    t.after(() => { api.close(); retireSyntheticWebSession(web.session); dbServer.$client.close(); rmSync(root, { force: true, recursive: true }); });
    const select = () => ({ patientId, archiveGeneration: generation, selectionEpoch: 1, visitId: null });
    const day = Math.floor(Date.now() / 86_400_000);
    const source = { patientId, patientVersion: 1, diagnoses: [{ code: 'BA00', day }], page: 0, documentId: null };
    const catalog = (_: string, value: string) => value === 'BA00' || value === 'A10BA02';
    const label = (system: string) => system === 'ATC' ? 'LocalDrugName' : 'LocalDiagnosisName';
    const clinical = (section: ClinicalProjection['operation'], input = source) => readDesktopSection(database, select(), input, section, catalog, day);
    assert.deepEqual(clinical('checkups').segments, []);
    database.prepare("INSERT INTO checkups(id,patient_id,date,title,status) VALUES ('visit',?,unixepoch(),'PrivateTitle','pending')").run(patientId);
    database.prepare("INSERT INTO therapies(id,patient_id,drug_name,atc,dosage,status,start_date) VALUES ('rx',?,'PrivateDrug','A10BA02','500 mg','suspended',unixepoch())").run(patientId);
    assert.deepEqual(clinical('therapies').segments.map(row => row.kind === 'patient_fact' && row.value), [
        { kind: 'therapy', atc: 'A10BA02', status: 'stopped', dose: 500, unit: 'mg' }]);
    assert.deepEqual(clinical('history').segments.map(row => row.kind === 'patient_fact' ? row.value.kind : row.kind),
        ['diagnosis', 'therapy', 'checkup', 'measurement', 'measurement', 'unrepresented']);
    assert.throws(() => clinical('diagnoses', { ...source, patientVersion: 2 }));
    const many = Array.from({ length: 101 }, () => ({ code: 'BA00', day }));
    assert.equal(clinical('diagnoses', { ...source, diagnoses: many }).segments.length, 100);
    assert.equal(clinical('diagnoses', { ...source, diagnoses: many, page: 1 }).segments.length, 2);
    for (const [index, documentId] of ['pdf', 'scan'].entries()) {
        database.prepare('INSERT INTO attachments(id,patient_id,name,type,size,path,data,document_source_ref,document_revision,document_freshness_epoch) VALUES (?,?,?,?,?,?,?,?,1,1)')
            .run(documentId, patientId, 'PrivateTitle', 'application/pdf', 1, 'private', 'PrivatePhoneCall', String(index + 1).repeat(64));
        const doc = readDesktopSection(database, select(), { ...source, documentId }, 'document', catalog, day);
        assert.equal(doc.sourceId, documentId);
        assert.deepEqual(doc.segments, [{ kind: 'unrepresented' }]);
        assert(!JSON.stringify(doc).includes('PrivateTitle'));
    }
    const blocked = stdio(t, ['claude_desktop', origin, randomUUID()], env);
    await blocked.send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
    blocked.notify();
    assert.deepEqual((await blocked.send('tools/list', {})).result.tools.map((v: { name: string }) => v.name), ['mediflow_apri']);
    await blocked.close();
    let other: ReturnType<typeof stdio> | undefined;
    for (const [host, provider, scope] of [['claude_desktop', 'anthropic', 'chat.claude'], ['chatgpt_codex_local', 'openai', 'chat.codex']] as const) {
        const result = await promisify(execFile)(process.execPath, [cli, 'collega', host, origin], { env });
        const { requestId, code } = JSON.parse(result.stdout);
        const mandate = createAgentMandateStore(database).create({ id: randomUUID(), durationMs: 120000, provider,
            operations: [scope, 'visita.apri', 'visita.nota', 'visita.chiudi', ...PROPOSAL_OPERATIONS], allowsClinicalEgress: true, publicKey,
            wrappedPrivateKey: 'ENC:' + 'A'.repeat(16) + ':' + 'A'.repeat(64) }, actor, generation);
        createAgentPairingStore(database).approve(requestId, code, mandate.id, actor, generation);
        const chat = stdio(t, [host, origin, requestId], env);
        const init = await chat.send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'synthetic', version: '1' } });
        assert.match(init.result.instructions, /prima del filtro/);
        chat.notify();
        const list = await chat.send('tools/list', {});
        assert.deepEqual(list.result.tools.map((v: { name: string }) => v.name).sort(),
            ['mediflow_apri', 'mediflow_bozza_visita', 'mediflow_leggi', 'mediflow_proponi', 'mediflow_richiedi']);
        const start = () => chat.call('mediflow_richiedi', { operation: 'measurements' }).then(r => JSON.parse(r.content[0].text).request as string);
        const request = await start();
        assert.match(request, /^[a-f0-9]{32}$/u);
        assert.equal((await chat.call('mediflow_leggi', { request })).isError, true);
        const lifetime = new AbortController();
        const tabKey = randomUUID();
        const prepare = (id: string, approved?: number[]): ReturnType<typeof previewDesktopRequest> => previewDesktopRequest(id, session.projection, generation, tabKey, lifetime.signal,
            { patientId, patientVersion: 1, diagnoses: null, documentId: null, page: 0, approved }, database, select, catalog, label);
        const preview = await prepare(request);
        assert.equal(preview.recipient.provider, provider);
        assert.throws(() => confirmDesktopRequest(request, session.projection, randomUUID(), preview.sha256));
        const delivery = confirmDesktopRequest(request, session.projection, tabKey, preview.sha256);
        const sibling = stdio(t, [host, origin, requestId], env);
        await sibling.send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'synthetic', version: '1' } });
        sibling.notify();
        assert.equal((await sibling.call('mediflow_leggi', { request, delivery })).isError, true);
        const orphan = JSON.parse((await sibling.call('mediflow_richiedi', { operation: 'history' })).content[0].text).request;
        await sibling.close();
        await assert.rejects(prepare(orphan));
        if (other) assert.equal((await other.call('mediflow_leggi', { request, delivery })).isError, true);
        assert.equal((await chat.call('mediflow_leggi', { request, delivery: request })).isError, true);
        const read = await chat.call('mediflow_leggi', { request, delivery });
        assert.equal(read.content[0].text, preview.json);
        const profile: ClinicalProjection = JSON.parse(preview.json);
        assert.equal(profile.facts.length, 2);
        assert.equal((await chat.call('mediflow_leggi', { request, delivery })).isError, true);
        const proposal = { version: 1, type: 'visit_note', action: 'refine', draftRevision: 0, patient: profile.patient,
            source: profile.source, revision: profile.revision, items: profile.facts.map(({ fact, reporters }, index) => ({
                fact, reporters, routing: index ? { disposition: 'phone_call' } : { disposition: 'patient_fact', section: 'findings' },
            })) };
        const draft = (p: object) => chat.call('mediflow_bozza_visita', { request, proposal: p });
        assert.equal((await draft({ ...proposal, source: profile.patient })).isError, true);
        assert.equal((await draft({ ...proposal, items: [...proposal.items].reverse() })).isError, true);
        assert.equal(JSON.parse((await draft(proposal)).content[0].text).draftRevision, 1);
        assert.equal((await draft(proposal)).isError, true);
        const finish = { ...proposal, action: 'finish', draftRevision: 1 };
        assert.equal((await draft({ ...finish, items: proposal.items.map(item => ({ ...item, routing: proposal.items[0].routing })) })).isError, true);
        for (let retry = 0; retry < 2; retry++) assert.equal(JSON.parse((await draft(finish)).content[0].text).status, 'deposited');
        const rows = database.prepare('SELECT id,items_ciphertext FROM agent_cassettes WHERE mandate_ref=? AND status=\'closed\'').all(mandate.id) as { id: string; items_ciphertext: string }[];
        assert.equal(rows.length, 1);
        const [item] = JSON.parse(rows[0].items_ciphertext);
        const note = JSON.parse(openAgentItemNode(privateKey, { mandateRef: mandate.id, visitId: rows[0].id, itemId: item.id, kind: 'note' }, item.envelope).toString());
        assert.match(note.text, /125 mm\[Hg\]/);
        assert.doesNotMatch(JSON.stringify(note), /130|PrivatePhoneCall|"two"/);
        assert.equal(database.prepare('SELECT COUNT(*) FROM entries').pluck().get(), 0);
        const segments = [{ kind: 'candidate', dayOffset: 0, value: { kind: 'checkup', status: 'planned' } },
            { kind: 'phone_call' }, { kind: 'third_party' }, { kind: 'tangent' },
            { kind: 'candidate', dayOffset: 0, value: { kind: 'checkup', status: 'cancelled' } }];
        const visitRequest = async () => JSON.parse((await chat.call('mediflow_richiedi', { operation: 'reviewed_visit', segments })).content[0].text).request;
        assert.equal((await chat.call('mediflow_richiedi', { operation: 'reviewed_visit', segments: [{ kind: 'phone_call', text: 'PrivateOther' }] })).isError, true);
        await assert.rejects(prepare(await visitRequest(), [1]));
        const visit = await visitRequest();
        const reviewed = await prepare(visit, [0]);
        const reviewedDelivery = confirmDesktopRequest(visit, session.projection, tabKey, reviewed.sha256);
        const reviewedRead = await chat.call('mediflow_leggi', { request: visit, delivery: reviewedDelivery });
        assert.equal(reviewedRead.content[0].text, reviewed.json);
        const reviewedProfile: ClinicalProjection = JSON.parse(reviewed.json);
        assert.equal(reviewedProfile.coverage, 'partial');
        assert.deepEqual(reviewedProfile.facts.map(f => f.value), [{ kind: 'checkup', status: 'planned' }]);
        const offer = await start();
        const offered = await prepare(offer);
        const offeredDelivery = confirmDesktopRequest(offer, session.projection, tabKey, offered.sha256);
        assert.equal((await chat.call('mediflow_leggi', { request: offer, delivery: offeredDelivery })).content[0].text, offered.json);
        const released: ClinicalProjection = JSON.parse(offered.json);
        const four = { version: 1, type: 'visit_note', action: 'finish', draftRevision: 0, patient: released.patient, source: released.source,
            revision: released.revision, items: released.facts.map(({ fact, reporters }) => ({ fact, reporters, routing: { disposition: 'patient_fact', section: 'findings' } })),
            proposals: [{ type: 'therapy', evidence: [released.facts[0].fact], atc: 'A10BA02', dose: 500, unit: 'mg' },
                { type: 'checkup', evidence: [], dayOffset: 30 }, { type: 'diagnosis', evidence: [], icd11: 'BA00' }] };
        const propose = (proposal: object) => chat.call('mediflow_proponi', { request: offer, proposal });
        const untouched = () => JSON.stringify(['entries', 'therapies', 'checkups', 'observations', 'patients'].map(table => database.prepare('SELECT * FROM ' + table).all()));
        const before = untouched();
        for (const refused of [
            { ...four, proposals: [{ ...four.proposals[0], note: 'PrivateOther' }] },
            { ...four, proposals: [{ ...four.proposals[0], atc: 'C09AA05' }] },
            { ...four, proposals: [{ ...four.proposals[2], evidence: [released.patient] }] },
            { ...four, proposals: [{ ...four.proposals[0], evidence: [released.facts[0].fact, released.facts[0].fact] }] },
            { ...four, proposals: [] }, { ...four, action: 'refine' },
        ]) assert.equal((await propose(refused)).isError, true);
        assert.equal((await chat.call('mediflow_bozza_visita', { request: offer, proposal: four })).isError, true);
        for (let retry = 0; retry < 2; retry++) assert.deepEqual(JSON.parse((await propose(four)).content[0].text), { draftRevision: 1, status: 'deposited', items: 4 });
        assert.equal((await propose({ ...four, proposals: four.proposals.slice(1) })).isError, true);
        const deposits = database.prepare("SELECT id,items_ciphertext FROM agent_cassettes WHERE mandate_ref=? AND status='closed' ORDER BY deposited_at,rowid").all(mandate.id) as { id: string; items_ciphertext: string }[];
        assert.equal(deposits.length, 2);
        const sealed = JSON.parse(deposits[1].items_ciphertext) as { id: string; kind: 'note' | 'therapy' | 'checkup' | 'diagnosis'; envelope: Parameters<typeof openAgentItemNode>[2] }[];
        const opened = sealed.map(({ id, kind, envelope }) => [kind, JSON.parse(openAgentItemNode(privateKey, { mandateRef: mandate.id, visitId: deposits[1].id, itemId: id, kind }, envelope).toString())] as const);
        assert.deepEqual(opened.map(([kind]) => kind), ['note', 'therapy', 'checkup', 'diagnosis']);
        const today = new Date(day * 86_400_000).toISOString().slice(0, 10);
        assert.deepEqual(opened[1][1].values, { drugName: 'LocalDrugName', atc: 'A10BA02', dosage: '500 mg', status: 'active', startDate: today });
        assert.equal(opened[1][1].origin.basis, 'chart');
        assert.match(opened[1][1].origin.evidence[0], /mm\[Hg\] · \d{4}-\d{2}-\d{2}$/u);
        assert.deepEqual(opened[2][1].values, { title: 'Controllo', date: new Date((day + 30) * 86_400_000).toISOString().slice(0, 10) });
        assert.deepEqual(opened[2][1].origin.evidence, []);
        assert.equal(opened[2][1].origin.basis, 'model');
        assert.deepEqual(opened[3][1].values, { description: 'LocalDiagnosisName', code: 'BA00', system: 'ICD-11', date: today });
        assert.equal(untouched(), before);
        assert.equal(database.prepare(`SELECT COUNT(*) FROM audit_events WHERE subject_ref=? AND event_type='agent.operation.attempted'
            AND outcome='success' AND redacted_metadata LIKE '%desktop_chat_deposit%'`).pluck().get(deposits[1].id), 1);
        const stale = await start();
        const second = await prepare(stale);
        const nextDelivery = confirmDesktopRequest(stale, session.projection, tabKey, second.sha256);
        assert.equal((await chat.call('mediflow_leggi', { request: stale, delivery: nextDelivery })).content[0].text, second.json);
        assert.equal((await chat.call('mediflow_bozza_visita', { request: stale, proposal: finish })).isError, true);
        if (other) {
            const staleProfile: ClinicalProjection = JSON.parse(second.json);
            const validFinish = { ...finish, draftRevision: 0, source: staleProfile.source, revision: staleProfile.revision,
                patient: staleProfile.patient, items: staleProfile.facts.map((f, index) => ({ ...proposal.items[index], fact: f.fact })) };
            createAgentMandateStore(database).revoke(mandate.id, actor, generation);
            assert.equal((await chat.call('mediflow_bozza_visita', { request: stale, proposal: validFinish })).isError, true);
            assert.equal(database.prepare('SELECT COUNT(*) FROM agent_cassettes WHERE mandate_ref=?').pluck().get(mandate.id), 2);
        }
        lifetime.abort();
        const wire = chat.output.join('\n');
        for (const sentinel of [patientId, actor, fiscalCode, fiscalCode.slice(-4), 'PrivateGiven', 'PrivateFamily', 'PrivateAddress',
            'PrivatePhoneCall', 'PrivateOther', 'PrivateLabel', 'LocalDrugName', 'LocalDiagnosisName', 'taxCodeLast4', mandate.id, requestId, root]) assert(!wire.includes(sentinel), 'private value on stdio');
        other = chat;
    }
});
