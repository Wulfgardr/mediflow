import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { readAgentRegistration, saveAgentCredential, saveAgentRegistration } from './credentials';
import { agentRequest, requestAgentVisitConfirmation, prepareAgentVisit, prepareAndDepositAgentVisit, resumeAgentVisit, AgentClientError, AgentVisitOpenedUnderPreviousMandate } from './visit-client';
import { parseAgentCommand, agentCommandFailure } from './commands';
import { agentBytes, openAgentItem } from '../../../lib/agent-cassette-crypto';
import { decryptData } from '../../../lib/security/security';
import { AGENT_OPERATIONS, VISIT_OPERATIONS, MANDATE_MAX_DURATION_MS } from '../../../lib/agent-mandate-contract';
import { createAgentMandateStore } from '../../../lib/agent-mandate-store';
import { createAgentRegistrationStore } from '../../../lib/agent-registration-store';
import { readAgentCassetteIndex } from '../../../lib/agent-cassette-store';
import { ambulatorioFixture, cf, fixture, sentinel, syntheticPdf } from './ambulatorio.test-support.ts';
import { reviewAgentFact } from '../../../lib/agent-visit-facts';

async function cli(args: string[], data: string, environment: Partial<NodeJS.ProcessEnv> = {}, input?: string) {
    const child = spawn(process.execPath, ['scripts/run-strip-types.mjs', 'packages/agent-client/src/cli.ts', ...args], {
        env: { ...process.env, ...environment, MEDIFLOW_DATA_DIR: path.join(data, 'unused-clinical') }, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    if (input !== undefined) { assert.ok(child.stdin); child.stdin.end(input); }
    assert.ok(child.stdout); assert.ok(child.stderr);
    let stdout = '', stderr = ''; child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; });
    const timeout = setTimeout(() => child.kill('SIGTERM'), 15000);
    const code = await new Promise<number | null>(resolve => child.once('close', resolve)); clearTimeout(timeout);
    return { code, stdout, stderr };
}
test('a malformed close response never confirms a partial deposit and the same plan can be resumed', async () => {
    const f = await fixture();
    try {
        for (const change of [{ status: 'open' }, { status: ['closed'] }, { revision: 7 }, { mandateRef: randomUUID() }, { visitId: randomUUID() }, { modelProvider: ['local'] },
            { modelProvider: 'openai' }, { allowsClinicalEgress: true }, { itemCount: 1 }, { agentRef: randomUUID() }]) {
            const id = randomUUID();
            f.onClose(change);
            await assert.rejects(prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, undefined, id),
                (error: unknown) => error instanceof AgentClientError && error.code === 'AGENT_HTTP_UNAVAILABLE' && error.visitId === id);
            f.onClose({});
            const receipt = await resumeAgentVisit(f.credentials, f.principal.agentRef, id);
            assert.equal(receipt.visitId, id);
            assert.equal(receipt.status, 'closed');
            assert.equal(receipt.itemCount, 6);
            assert.equal(f.rows().filter(entry => entry.id === id).length, 1);
        }
    } finally { await f.cleanup(); }
});

test('the real CLI reuses the kit extraction and deposits separate encrypted PDF, note and structured proposals without a cookie', async () => {
    const f = await fixture();
    try {
        const result = await cli(['deposita', '--credenziali', f.credentials, '--agente', f.principal.agentRef, '--estrazione', f.file, '--cf', cf, '--visita', randomUUID(), '--trascrizione', f.transcription], f.root);
        assert.equal(result.code, 0, result.stderr); const receipt = JSON.parse(result.stdout);
        assert.equal(receipt.status, 'closed'); assert.equal(receipt.itemCount, 7); assert.equal(f.rows().length, 1);
        assert.ok(!JSON.stringify(result).includes(f.token)); assert.ok(!JSON.stringify(result).includes(sentinel)); assert.ok(!JSON.stringify(result).includes(cf));
        assert.ok(f.bodies.every(body => !body.includes(sentinel) && !body.includes(cf) && !body.includes('Principio inventato')));
        const row = f.rows()[0], wrapped = row.wrappedPrivateKey.split(':');
        const privateBytes = agentBytes(await decryptData(wrapped[2], wrapped[1], f.masterKey) as string);
        try {
            const key = await crypto.subtle.importKey('pkcs8', privateBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
            const items = JSON.parse(row.itemsCiphertext);
            assert.deepEqual(items.map((item: { kind: string }) => item.kind), ['pdf', 'note', 'therapy', 'diagnosis', 'service', 'exemption', 'transcription']);
            const opened = JSON.parse(new TextDecoder().decode(await openAgentItem(key, { mandateRef: row.mandateRef, visitId: row.id, itemId: items[2].id, kind: 'therapy' }, items[2].envelope)));
            assert.deepEqual(opened.values, f.extraction.sources[0].facts[1].values);
        } finally { privateBytes.fill(0); }
        const saved = fs.readFileSync(path.join(f.credentials, 'visit-' + receipt.visitId + '.json'), 'utf8');
        assert.ok(!saved.includes(sentinel)); assert.ok(!saved.includes(cf)); assert.ok(!saved.includes(f.token));
        if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(f.credentials, 'visit-' + receipt.visitId + '.json')).mode & 0o777, 0o600);
    } finally { await f.cleanup(); }
});

test('WUL-928: agent deposit seals the documented diagnosis with its source and keeps the kit candidate separate', async () => {
    const f = await fixture();
    try {
        const source = f.extraction.sources[0];
        const quote = 'Diagnosi: ICD-10 I10 Ipertensione arteriosa essenziale';
        const text = `Codice fiscale paziente: ${cf}\nData visita: 17/11/2026\n${quote}`;
        const bytes = Buffer.from('%PDF-1.4\n' + text);
        fs.writeFileSync(path.join(f.files, source.fileName), bytes);
        source.sha256 = createHash('sha256').update(bytes).digest('hex');
        const documented = { description: 'Ipertensione arteriosa essenziale', code: 'I10', system: 'ICD-10' };
        const diagnosis = { kind: 'diagnosis', values: { ...documented, proposedCode: 'BA00',
            proposedSystem: 'ICD-11', codeStatus: 'proposto' }, quote };
        const facts = source.facts.map(fact => fact.kind === 'diagnosis' ? diagnosis : fact);
        fs.writeFileSync(f.file, JSON.stringify({ ...f.extraction, sources: [{ ...source, facts }] }));
        const result = await cli(['deposita', '--credenziali', f.credentials, '--agente', f.principal.agentRef,
            '--estrazione', f.file, '--cf', cf, '--visita', randomUUID()], f.root);
        assert.equal(result.code, 0, result.stderr);
        const row = f.rows()[0];
        const [, iv, wrapped] = row.wrappedPrivateKey.split(':');
        const privateBytes = agentBytes(await decryptData(wrapped, iv, f.masterKey) as string);
        try {
            const key = await crypto.subtle.importKey('pkcs8', privateBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
            const [item] = JSON.parse(row.itemsCiphertext).filter((item: { kind: string }) => item.kind === 'diagnosis');
            const opened = JSON.parse(new TextDecoder().decode(await openAgentItem(key, { mandateRef: row.mandateRef,
                visitId: row.id, itemId: item.id, kind: 'diagnosis' }, item.envelope)));
            assert.deepEqual(opened, { values: diagnosis.values, quote,
                source: { sha256: source.sha256, fileName: source.fileName, documentDate: source.documentDate } });
            assert.deepEqual(reviewAgentFact('diagnosis', opened.values, text, quote)?.blockers, []);
            const unlabelledQuote = 'Diagnosi: I10 Ipertensione arteriosa essenziale';
            assert.ok(reviewAgentFact('diagnosis', opened.values, unlabelledQuote, unlabelledQuote)?.blockers.includes('Codice della diagnosi da verificare sulla fonte.'));
        } finally { privateBytes.fill(0); }
    } finally { await f.cleanup(); }
});
test('CLI replacement preserves the pending original until the corrected deposit closes and retries with the same receipt', async () => {
    const f = await fixture();
    try {
        const previousId = randomUUID(), correctedId = randomUUID();
        const deposit = (id: string, extra: string[] = []) => cli([
            'deposita', '--credenziali', f.credentials, '--agente', f.principal.agentRef,
            '--estrazione', f.file, '--cf', '-', '--visita', id, ...extra,
        ], f.root, {}, cf + '\n');
        const incoming = () => readAgentCassetteIndex(f.database, f.principal.actorRef, null).visits.map(visit => visit.id);
        assert.equal((await deposit(previousId)).code, 0);
        assert.deepEqual(incoming(), [previousId]);
        f.extraction.sources[0].facts[0].values.text = 'Nota sintetica corretta.';
        fs.writeFileSync(f.file, JSON.stringify(f.extraction));
        const oldCommand = await deposit(previousId);
        assert.equal(JSON.parse(oldCommand.stderr).error, 'AGENT_STATE_INVALID');

        f.drop();
        const replace = () => deposit(correctedId, ['--sostituisce', previousId]);
        assert.equal(JSON.parse((await replace()).stderr).error, 'AGENT_HTTP_UNAVAILABLE');
        assert.deepEqual(incoming(), [previousId]);
        f.extraction.preparedAt = '2026-11-18T08:00:00Z';
        fs.writeFileSync(f.file, JSON.stringify(f.extraction));
        const corrected = await replace();
        assert.equal(corrected.code, 0, corrected.stderr);
        assert.equal(JSON.parse(corrected.stdout).visitId, correctedId);
        assert.deepEqual(incoming(), [correctedId]);
        assert.deepEqual(await replace(), corrected);
        assert.deepEqual(incoming(), [correctedId]);
    } finally { await f.cleanup(); }
});
const stages = ['visita.apri', 'visita.allega', 'visita.nota', 'visita.proponi.terapia', 'visita.proponi.diagnosi',
    'visita.proponi.prestazione', 'visita.proponi.esenzione', 'visita.trascrizione', 'visita.chiudi'];
for (const [index, stage] of stages.entries()) test(`lost response after ${stage} resumes the immutable plan without duplicate elements or audit`, async () => {
    const f = await fixture(), visitId = randomUUID();
    try {
        f.drop(stage);
        await assert.rejects(prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, f.transcription, visitId), error =>
            error instanceof AgentClientError && error.visitId === visitId && error.code === 'AGENT_HTTP_UNAVAILABLE');
        assert.deepEqual(f.events, stages.slice(0, index + 1));
        const file = path.join(f.credentials, 'visit-' + visitId + '.json'), snapshot = fs.readFileSync(file);
        fs.writeFileSync(path.join(f.files, 'nota-visita.pdf'), 'changed after the first attempt');
        const receipt = await resumeAgentVisit(f.credentials, f.principal.agentRef, visitId);
        assert.equal(receipt.visitId, visitId);
        assert.equal(receipt.status, 'closed');
        assert.equal(receipt.itemCount, 7);
        assert.equal(receipt.revision, 9);
        assert.deepEqual(await resumeAgentVisit(f.credentials, f.principal.agentRef, visitId), receipt);
        assert.equal(f.rows().length, 1);
        assert.deepEqual(fs.readFileSync(file), snapshot);
        assert.equal(f.events.filter(value => value === 'visita.nota').length, stage === 'visita.apri' || stage === 'visita.allega' ? 2 : 3);
        assert.equal(f.events.filter(value => value === 'visita.chiudi').length, 1);
        const audits = f.database.prepare('SELECT count(*) FROM audit_events WHERE subject_ref = ? AND event_type = ?').pluck();
        assert.equal(audits.get(visitId, 'agent.cassette.opened'), 1);
        assert.equal(audits.get(visitId, 'agent.item.deposited'), 7);
        assert.equal(audits.get(visitId, 'agent.cassette.closed'), 1);
    } finally { await f.cleanup(); }
});
for (const mutation of ['hash', 'foreign-patient', 'unsupported-fact', 'symlink', 'scope'] as const) test(`${mutation} is refused before the first deposit POST`, async () => {
    const f = await fixture();
    try {
        if (mutation === 'hash') fs.writeFileSync(path.join(f.files, 'nota-visita.pdf'), '%PDF-1.4 changed');
        if (mutation === 'foreign-patient') { f.extraction.sources[0].patient.taxCode = 'CF_TEST_00000072'; fs.writeFileSync(f.file, JSON.stringify(f.extraction)); }
        if (mutation === 'unsupported-fact') { f.extraction.sources[0].facts[1].kind = 'prosthetic'; fs.writeFileSync(f.file, JSON.stringify(f.extraction)); }
        if (mutation === 'symlink') { fs.renameSync(path.join(f.files, 'nota-visita.pdf'), path.join(f.files, 'original.pdf')); fs.symlinkSync('original.pdf', path.join(f.files, 'nota-visita.pdf')); }
        if (mutation === 'scope') f.scope();
        await assert.rejects(prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf));
        assert.deepEqual(f.events, []); assert.equal(f.rows().length, 0);
        assert.ok(fs.readdirSync(f.credentials).every(name => !name.startsWith('visit-')));
    } finally { await f.cleanup(); }
});
test('HTTP denials cannot leak the bearer or clinical text through CLI errors', async () => {
    const f = await fixture();
    try {
        f.deny(); const result = await cli(['deposita', '--credenziali', f.credentials, '--agente', f.principal.agentRef, '--estrazione', f.file, '--cf', cf, '--visita', randomUUID()], f.root);
        assert.equal(result.code, 1); assert.equal(result.stdout, '');
        assert.ok(!result.stderr.includes(f.token)); assert.ok(!result.stderr.includes(sentinel));
        assert.equal(JSON.parse(result.stderr).status, 403); assert.equal(f.rows().length, 0);
    } finally { await f.cleanup(); }
});
test('foreign origins, paths and extra secret flags are rejected and failures contain only fixed fields', () => {
    for (const origin of ['https://127.0.0.1:1234', 'http://localhost:1234', 'http://example.invalid', 'http://127.0.0.1:1234/path', 'http://user:secret@127.0.0.1:1234']) assert.throws(() => agentRequest(origin, '/api/agent/v1/context'));
    assert.throws(() => parseAgentCommand(['deposita', '--agente', 'synthetic', '--pin', 'SYNTHETIC_SECRET']));
    assert.deepEqual(agentCommandFailure(new Error(sentinel)), { error: 'AGENT_INPUT_INVALID' });
});
test('preparation keeps each source hash and rejects a note converted from a structured fact', async () => {
    const f = await fixture();
    try {
        f.extraction.sources[0].fileName = 'other.pdf'; fs.renameSync(path.join(f.files, 'nota-visita.pdf'), path.join(f.files, 'other.pdf')); fs.writeFileSync(f.file, JSON.stringify(f.extraction));
        assert.throws(() => prepareAgentVisit(f.mandate.publicKey, f.principal.agentRef, f.mandate.id, f.file, cf), /AGENT_INPUT_INVALID/);
        assert.equal(f.rows().length, 0);
    } finally { await f.cleanup(); }
});

test('overlapping deposits verify the same encrypted items and close only once', async () => {
    const f = await fixture(), id = randomUUID();
    try {
        const deposit = () => prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, undefined, id);
        f.deny();
        await assert.rejects(deposit(), /AGENT_ACCESS_DENIED/);
        f.allow();
        renew(f);
        let completed: Awaited<ReturnType<typeof deposit>> | undefined;
        f.afterNote(async () => {
            f.afterNote(() => undefined);
            completed = await deposit();
        });
        assert.deepEqual(await deposit(), completed);
        assert.equal(f.rows().length, 1);
        assert.equal(f.events.filter(op => op === 'visita.chiudi').length, 1);
    } finally { await f.cleanup(); }
});

test('a shortened plan cannot close a partially deposited visit', async () => {
    const f = await fixture(), id = randomUUID();
    try {
        f.drop();
        await assert.rejects(prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, undefined, id), /AGENT_HTTP_UNAVAILABLE/);
        const file = path.join(f.credentials, 'visit-' + id + '.json'), original = fs.readFileSync(file);
        const plan = JSON.parse(original.toString());
        plan.items.length = 2;
        fs.writeFileSync(file, JSON.stringify(plan));
        await assert.rejects(resumeAgentVisit(f.credentials, f.principal.agentRef, id), /AGENT_STATE_INVALID/);
        assert.ok(!f.events.includes('visita.chiudi'));
        fs.writeFileSync(file, original);
        assert.equal((await resumeAgentVisit(f.credentials, f.principal.agentRef, id)).itemCount, 6);
    } finally { await f.cleanup(); }
});

test('a closed receipt requires the requested visit and every saved item, including its ciphertext', async () => {
    const f = await fixture(), id = randomUUID(), other = randomUUID();
    try {
        const receipt = await prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, undefined, id);
        const file = path.join(f.credentials, 'visit-' + id + '.json'), original = fs.readFileSync(file);
        const archived = f.rows();
        fs.writeFileSync(path.join(f.credentials, 'visit-' + other + '.json'), original, { mode: 0o600 });
        await assert.rejects(resumeAgentVisit(f.credentials, f.principal.agentRef, other), /AGENT_STATE_INVALID/);
        const plan = JSON.parse(original.toString());
        delete plan.checksum;
        const [pdf, note, therapy] = plan.items;
        for (const items of [plan.items.slice(1), [{ ...pdf, id: randomUUID() }, ...plan.items.slice(1)],
            [pdf, { ...note, envelope: therapy.envelope, byteLength: therapy.byteLength }, ...plan.items.slice(2)]]) {
            fs.writeFileSync(file, JSON.stringify({ ...plan, items }));
            await assert.rejects(resumeAgentVisit(f.credentials, f.principal.agentRef, id), AgentClientError);
            assert.deepEqual(f.rows(), archived);
        }
        fs.writeFileSync(file, original);
        assert.deepEqual(await resumeAgentVisit(f.credentials, f.principal.agentRef, id), receipt);
    } finally { await f.cleanup(); }
});

test('repeating the same explicit visit command reuses the original envelopes and rejects changed prepared input', async () => {
    const f = await fixture(), visitId = randomUUID();
    try {
        const first = await prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, undefined, visitId);
        const bytes = fs.readFileSync(path.join(f.credentials, 'visit-' + visitId + '.json'));
        const audits = f.database.prepare('SELECT count(*) FROM audit_events').pluck().get();
        assert.deepEqual(await prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, undefined, visitId), first);
        assert.deepEqual(fs.readFileSync(path.join(f.credentials, 'visit-' + visitId + '.json')), bytes);
        assert.equal(f.database.prepare('SELECT count(*) FROM audit_events').pluck().get(), audits);
        f.extraction.preparedAt = '2026-11-17T09:00:00Z'; fs.writeFileSync(f.file, JSON.stringify(f.extraction));
        await assert.rejects(prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, undefined, visitId), /AGENT_STATE_INVALID/);
        assert.deepEqual(fs.readFileSync(path.join(f.credentials, 'visit-' + visitId + '.json')), bytes);
    } finally { await f.cleanup(); }
});

function renew(f: Awaited<ReturnType<typeof fixture>>, provider: 'local' | 'openai' = 'local') {
    const allowsClinicalEgress = provider === 'openai';
    const nextMandate = createAgentMandateStore(f.database, () => f.mandate.createdAt).create({
        id: randomUUID(),
        durationMs: MANDATE_MAX_DURATION_MS,
        operations: [...AGENT_OPERATIONS],
        provider,
        allowsClinicalEgress,
        publicKey: f.mandate.publicKey,
        wrappedPrivateKey: f.mandate.wrappedPrivateKey,
    }, f.mandate.actorRef, f.mandate.archiveGeneration);
    Object.assign(f.principal, { mandateRef: nextMandate.id, modelProvider: provider, allowsClinicalEgress });
    f.mandate.id = nextMandate.id;
    saveAgentCredential(f.credentials, { agentRef: f.principal.agentRef, mandateRef: nextMandate.id, token: f.token, expiresAt: nextMandate.expiresAt, origin: f.origin });
    return nextMandate;
}

test('a renewal after the first committed items preserves the original plan and reports the blocked visit', async () => {
    const f = await fixture(), id = randomUUID();
    const deposit = () => prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, undefined, id);
    try {
        f.drop();
        await assert.rejects(deposit(), /AGENT_HTTP_UNAVAILABLE/);
        const file = path.join(f.credentials, 'visit-' + id + '.json'), original = fs.readFileSync(file);
        const archived = f.rows();
        renew(f);
        const blocked = { code: 'AGENT_STATE_INVALID', status: 409, visitId: id };
        await assert.rejects(resumeAgentVisit(f.credentials, f.principal.agentRef, id), blocked);
        await assert.rejects(deposit(), blocked);
        await assert.rejects(resumeAgentVisit(f.credentials, f.principal.agentRef, id), blocked);
        assert.deepEqual(fs.readFileSync(file), original);
        assert.deepEqual(f.rows(), archived);
    } finally { await f.cleanup(); }
});

test('retrying the same visit after mandate renewal re-seals identical inputs for the new mandate while still rejecting changed inputs', async () => {
    const f = await fixture(), visitId = randomUUID();
    try {
        f.deny();
        await assert.rejects(prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, undefined, visitId), error => {
            return error instanceof AgentClientError && error.code === 'AGENT_ACCESS_DENIED';
        });
        const original = path.join(f.credentials, 'visit-' + visitId + '.json');
        const bytes = fs.readFileSync(original);
        renew(f);
        await assert.rejects(prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, undefined, visitId), /AGENT_ACCESS_DENIED/);
        assert.equal(f.rows().length, 0);
        const nextMandate = renew(f);
        f.allow();
        f.drop();
        await assert.rejects(prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, undefined, visitId), /AGENT_HTTP_UNAVAILABLE/);
        assert.deepEqual(fs.readFileSync(original), bytes);
        const deposited = await resumeAgentVisit(f.credentials, f.principal.agentRef, visitId);
        assert.deepEqual(await prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, undefined, visitId), deposited);
        assert.equal(f.rows().length, 1);
        assert.equal(deposited.status, 'closed');
        assert.equal(deposited.mandateRef, nextMandate.id);
        f.extraction.preparedAt = '2026-11-18T10:00:00Z';
        fs.writeFileSync(f.file, JSON.stringify(f.extraction));
        await assert.rejects(prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, undefined, visitId), /AGENT_STATE_INVALID/);
    } finally { await f.cleanup(); }
});

test('WUL-973: the CLI reads the decision without exposing identifiers, notes or credentials', async () => {
    const f = await fixture();
    try {
        const reference = f.confirmationRef, coverage = path.join(f.root, 'coverage');
        const read = () => cli(['esito-conferma', '--credenziali', f.credentials, '--agente', f.principal.agentRef, '--riferimento', reference], f.root, { NODE_V8_COVERAGE: coverage });
        const decision = { stato: 'parziale', registrate: 1, giaInScheda: 2, corrette: 1, scartate: 1, restano: 3 };
        for (const outcome of [decision, { stato: 'sostituita', da: randomUUID() }, { stato: 'da_verificare' }, undefined]) {
            f.onConfirmation({ status: 'unavailable', outcome, ignored: [cf, sentinel, f.token] });
            const result = await read();
            assert.equal(result.code, 0, result.stderr);
            assert.deepEqual(JSON.parse(result.stdout), { status: 'unavailable',
                ...(outcome ? { outcome: 'da' in outcome ? { stato: 'sostituita' } : outcome } : {}) });
            assert.ok(![cf, sentinel, f.token].some(value => result.stderr.includes(value)));
        }
        f.onConfirmation({ outcome: { ...decision, note: sentinel } });
        const failure = await read();
        assert.equal(failure.code, 1);
        assert.equal(failure.stdout, '');
        assert.deepEqual(JSON.parse(failure.stderr), { error: 'AGENT_HTTP_UNAVAILABLE' });
        assert.ok(!fs.existsSync(path.join(f.root, 'unused-clinical', 'medical.db')));
        const loaded = fs.readdirSync(coverage).flatMap(file => {
            const report: { result: { url: string }[] } = JSON.parse(fs.readFileSync(path.join(coverage, file), 'utf8'));
            return report.result;
        });
        assert.ok(loaded.some(script => script.url.endsWith('/packages/agent-client/src/visit-client.ts')));
        assert.ok(!loaded.some(script => /better-sqlite3|\/lib\/(?:db-server|sqlite-schema-open)\./u.test(script.url)));
    } finally { await f.cleanup(); }
});

test('WUL-973: an older server, historical decisions and an invalid outcome stay distinct', async () => {
    const f = await fixture();
    try {
        const reference = f.confirmationRef;
        const read = () => requestAgentVisitConfirmation(f.credentials, f.principal.agentRef, { reference });
        assert.deepEqual(await read(), { reference, status: 'waiting' });
        const counts = { registrate: 0, giaInScheda: 0, corrette: 0, scartate: 0, restano: 0 };
        for (const [status, outcome] of [
            ['applied', { ...counts, stato: 'registrata', giaInScheda: 1 }],
            ['waiting', { ...counts, stato: 'in_attesa', restano: 1 }],
            ['not_applied', { ...counts, stato: 'scartata', scartate: 1 }],
            ['unavailable', { stato: 'registrata' }], ['unavailable', { stato: 'parziale' }],
            ['unavailable', { stato: 'incompleta' }], ['unavailable', { stato: 'sostituita', da: randomUUID() }],
        ]) {
            f.onConfirmation({ outcome, status });
            assert.deepEqual(await read(), { reference, status, outcome });
        }
        const valid = { ...counts, stato: 'registrata', registrate: 1 };
        for (const outcome of [null, [], {}, { stato: sentinel }, { stato: 'sostituita' }, { stato: 'sostituita', da: cf },
            { ...valid, corrette: undefined }, { ...valid, giaInScheda: -1 }, { ...valid, scartate: 0.5 }, { ...valid, restano: '1' },
            { ...valid, corrette: 2 }, { ...valid, restano: 1 }, { ...valid, stato: 'da_verificare' }]) {
            f.onConfirmation({ outcome });
            await assert.rejects(read, /AGENT_HTTP_UNAVAILABLE/u);
        }
        for (const change of [{ reference: randomUUID() }, { status: 'other' }]) {
            f.onConfirmation(change);
            await assert.rejects(read, /AGENT_HTTP_UNAVAILABLE/u);
        }
    } finally { await f.cleanup(); }
});

test('WUL-973: reading the outcome neither creates credentials nor writes a renewed mandate', async () => {
    const f = await fixture();
    try {
        const read = (directory: string) => requestAgentVisitConfirmation(directory, f.principal.agentRef, { reference: f.confirmationRef });
        const missing = path.join(f.root, 'missing');
        await assert.rejects(read(missing), /AGENT_ACCESS_DENIED/u);
        assert.equal(fs.existsSync(missing), false);
        f.installRegistration();
        const cached = path.join(f.credentials, f.principal.agentRef + '.json');
        fs.unlinkSync(cached);
        assert.deepEqual(await read(f.credentials), { reference: f.confirmationRef, status: 'waiting' });
        assert.equal(f.pulls(), 1);
        assert.equal(fs.existsSync(cached), false);
    } finally { await f.cleanup(); }
});

test('the file-descriptor oracle detects a real synthetic SQLite connection as its positive control', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-agent-fd-control-')), file = path.join(root, 'synthetic-control.db');
    const child = spawn(process.execPath, ['-e', "const Database=require('better-sqlite3');const db=new Database(process.argv[1]);db.exec('CREATE TABLE synthetic(id INTEGER)');process.stdout.write('READY\\n');setInterval(()=>{},1000);", file], { stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    try {
        await new Promise<void>((resolve, reject) => { const timer = setTimeout(() => reject(new Error('SYNTHETIC_FD_CONTROL_TIMEOUT')), 5000); child.stdout.once('data', () => { clearTimeout(timer); resolve(); }); });
        assert.match(execFileSync('lsof', ['-a', '-p', String(child.pid), '-Fn'], { encoding: 'utf8' }), /synthetic-control\.db(?:\n|$)/u);
    } finally { child.kill('SIGTERM'); await closed; fs.rmSync(root, { recursive: true, force: true }); }
});

test('cancellation after one committed note leaves an open recoverable cassette and never sends close or structured proposals', async () => {
    const f = await fixture(), controller = new AbortController();
    try {
        f.afterNote(() => controller.abort());
        await assert.rejects(prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, undefined, undefined, controller.signal), error => error instanceof AgentClientError && error.code === 'AGENT_CANCELLED');
        assert.equal(f.rows()[0].status, 'open');
        assert.deepEqual(JSON.parse(f.rows()[0].itemsCiphertext).map((item: { kind: string }) => item.kind), ['pdf', 'note']);
        assert.ok(!f.events.includes('visita.chiudi')); assert.ok(!f.events.includes('visita.proponi.terapia'));
    } finally { await f.cleanup(); }
});

test('CLI pairing prints only the comparison code and completes only after approval, retaining the secret in owner-only files', async () => {
    const f = await fixture('local', [...VISIT_OPERATIONS]);
    try {
        const requested = await cli(['collega', '--credenziali', f.credentials, '--origine', f.origin, '--nome', 'Synthetic CLI pairing'], f.root);
        assert.equal(requested.code, 0, requested.stderr); const receipt = JSON.parse(requested.stdout);
        assert.match(receipt.code, /^[A-F0-9]{8}$/u); assert.equal(receipt.status, 'pending');
        const file = path.join(f.credentials, 'pairing-' + receipt.requestId + '.json');
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.ok(!requested.stdout.includes(saved.claim));
        if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        const pending = await cli(['completa', '--credenziali', f.credentials, '--richiesta', receipt.requestId], f.root);
        assert.equal(pending.code, 0, pending.stderr); assert.equal(JSON.parse(pending.stdout).status, 'pending');
        assert.ok(!fs.existsSync(path.join(f.credentials, receipt.requestId + '.json')));
        f.pairings.approve(receipt.requestId, receipt.code, f.mandate.id, f.actorRef, f.generation);
        const approved = await cli(['completa', '--credenziali', f.credentials, '--richiesta', receipt.requestId], f.root);
        assert.equal(approved.code, 0, approved.stderr); assert.equal(JSON.parse(approved.stdout).status, 'approved');
        const credential = JSON.parse(fs.readFileSync(path.join(f.credentials, receipt.requestId + '.json'), 'utf8'));
        assert.ok(!approved.stdout.includes(credential.token)); assert.ok(!approved.stderr.includes(credential.token));
        assert.equal(f.run(() => f.pairings.principal(credential.token))?.agentRef, receipt.requestId);
    } finally { await f.cleanup(); }
});

test('an enabled ambient HTTP proxy cannot receive or block the loopback deposit', async () => {
    const f = await fixture();
    try {
        const result = await cli(['deposita', '--credenziali', f.credentials, '--agente', f.principal.agentRef, '--estrazione', f.file, '--cf', cf, '--visita', randomUUID()], f.root,
            { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '' });
        assert.equal(result.code, 0, result.stderr); assert.equal(JSON.parse(result.stdout).status, 'closed');
    } finally { await f.cleanup(); }
});

test('a database-shaped input is rejected before opening its file descriptor', async () => {
    const f = await fixture(), file = path.join(f.files, 'synthetic-input.db'), open = fs.openSync; let opened = 0;
    try {
        fs.writeFileSync(file, f.database.serialize());
        fs.openSync = ((target: fs.PathLike, ...args: unknown[]) => { if (String(target) === file) opened++; return Reflect.apply(open, fs, [target, ...args]); }) as typeof fs.openSync;
        assert.throws(() => prepareAgentVisit(f.mandate.publicKey, f.principal.agentRef, f.mandate.id, file, cf), /AGENT_INPUT_INVALID/);
        assert.equal(opened, 0);
    } finally { fs.openSync = open; await f.cleanup(); }
});


test('the real CLI reads a bounded fiscal code from stdin without putting it in process arguments', async () => {
    const f = await fixture();
    try {
        const result = await cli(['deposita', '--credenziali', f.credentials, '--agente', f.principal.agentRef, '--estrazione', f.file, '--cf', '-', '--visita', randomUUID()], f.root, {}, cf + '\n');
        assert.equal(result.code, 0, result.stderr);
        assert.equal(JSON.parse(result.stdout).status, 'closed');
        assert.ok(!JSON.stringify(result).includes(cf));
        assert.ok(f.bodies.every(body => !body.includes(cf)));
    } finally { await f.cleanup(); }
});

test('oversized or empty stdin is refused without depositing or echoing its content', async () => {
    const f = await fixture();
    try {
        for (const input of ['', cf.repeat(16)]) {
            const result = await cli(['deposita', '--credenziali', f.credentials, '--agente', f.principal.agentRef, '--estrazione', f.file, '--cf', '-', '--visita', randomUUID()], f.root, {}, input);
            assert.equal(result.code, 1);
            assert.deepEqual(JSON.parse(result.stderr), { error: 'AGENT_INPUT_INVALID' });
            assert.ok(!JSON.stringify(result).includes(cf));
        }
        assert.equal(f.rows().length, 0);
        assert.deepEqual(f.events, []);
    } finally { await f.cleanup(); }
});

test('the CLI saves a renewable registration privately and pulls the current mandate without printing its tokens', async () => {
    const f = await fixture('local', [...VISIT_OPERATIONS]);
    try {
        const requested = await cli(['collega', '--credenziali', f.credentials, '--origine', f.origin, '--nome', 'Synthetic renewable CLI'], f.root);
        assert.equal(requested.code, 0, requested.stderr);
        const { requestId, code } = JSON.parse(requested.stdout);
        f.pairings.approve(requestId, code, f.mandate.id, f.actorRef, f.generation, true);
        const completed = await cli(['completa', '--credenziali', f.credentials, '--richiesta', requestId], f.root);
        assert.equal(completed.code, 0, completed.stderr);
        assert.deepEqual(JSON.parse(completed.stdout), { agentRef: requestId, status: 'registered' });
        const stored = readAgentRegistration(f.credentials, requestId)!;
        assert.match(stored.token, /^mfr_/u);
        assert.ok(!JSON.stringify(completed).includes(stored.token));
        if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(f.credentials, requestId + '.registration.json')).mode & 0o777, 0o600);

        f.installRegistration();
        const pulled = await cli(['ritira', '--credenziali', f.credentials, '--agente', f.principal.agentRef], f.root);
        assert.equal(pulled.code, 0, pulled.stderr);
        assert.equal(JSON.parse(pulled.stdout).mandateRef, f.mandate.id);
        assert.ok(!JSON.stringify(pulled).includes(f.token));
        assert.ok(!JSON.stringify(pulled).includes(f.longToken));
    } finally { await f.cleanup(); }
});

for (const mode of ['expired', 'refused'] as const) test(`the CLI automatically pulls on a ${mode} mandate before encrypting a new visit`, async () => {
    const f = await fixture();
    try {
        f.installRegistration();
        saveAgentCredential(f.credentials, { agentRef: f.principal.agentRef, mandateRef: f.mandate.id, origin: f.origin,
            token: 'mfa_' + 'Y'.repeat(43), expiresAt: Date.now() + (mode === 'expired' ? -1000 : 3600000) });
        const result = await cli(['deposita', '--credenziali', f.credentials, '--agente', f.principal.agentRef, '--estrazione', f.file,
            '--cf', cf, '--visita', randomUUID()], f.root);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(JSON.parse(result.stdout).status, 'closed');
        assert.equal(f.pulls(), 1);
    } finally { await f.cleanup(); }
});

test('Ambulatorio admits only a verified visit and retries the same encrypted deposit', {
    skip: process.platform === 'win32',
}, async () => {
    const f = await ambulatorioFixture();
    const { home, send } = f;
    const descriptors = () => execFileSync('lsof', ['-a', '-p', String(f.pid()), '-Fn'], { encoding: 'utf8' });
    const physician = 'CF_TEST_00000007', foreign = 'CF_TEST_00000011';
    const pdf = (name: string, lines: string[]) => syntheticPdf(f.files, name, lines);
    const quote = 'Assume Paracetamolo 500 mg al bisogno.';
    await pdf('sintetico.pdf', ['Codice fiscale paziente: ' + cf, 'CODICE FISCALE DEL MEDICO: ' + physician, 'Documento sintetico consentito']);
    const dettato = 'Visita sintetica di Qax Sintetica senza codice fiscale. ' + quote;
    try {
        assert.equal(spawnSync('pdftotext', ['-v']).status, 0, 'Install poppler-utils for the Ambulatorio acceptance test');
        const acquired = await send('mediflow_acquisisci_visita', { dettato, inizio: new Date(Date.now() - 60000).toISOString() });
        const { visitId } = acquired;
        assert.doesNotMatch(descriptors(), /\.db(?:-wal|-shm)?(?:\n|$)/u);
        const expectStep = (state: string, next: string) => {
            const step = f.step();
            assert.ok(step);
            assert.deepEqual(step, { version: 1, channel: 'visit_agent', state, next, hint: f.hint() });
            assert.ok(step.hint.length > 10);
            for (const secret of [visitId, physician, cf, cf.slice(-4), quote, 'Documento sintetico', 'Qax Sintetica', f.token]) {
                assert.ok(!JSON.stringify(step).includes(secret));
            }
        };
        expectStep('identity_pending', 'confirm_identity');
        assert.deepEqual(await send('mediflow_apri_conferma_visita', { visitId }), { error: 'DEPOSITO_NON_AVVIATO' });
        expectStep('denied', 'check_request');
        assert.equal(acquired.stato, 'CF da confermare');
        assert.deepEqual(acquired.pdf_accettati, []);
        assert.equal(acquired.cf_proposto_suffisso, cf.slice(-4));
        assert.ok(!JSON.stringify(acquired).includes(cf));
        await pdf('discordante.pdf', ['Codice fiscale paziente: ' + cf, 'Altro paziente codice fiscale: ' + foreign, 'DOCUMENTO_DA_ESCLUDERE']);
        await pdf('ruoli-discordanti.pdf', ['Codice fiscale paziente: ' + cf, 'CODICE FISCALE DEL MEDICO: ' + physician,
            'Altro paziente codice fiscale: ' + physician, 'DOCUMENTO_DA_ESCLUDERE']);
        assert.equal((await send('mediflow_acquisisci_visita', { dettato })).visitId, visitId);
        const scheda = '## Nota clinica\nS: Riferisce dolore sintetico.\nO: Rilievi non riportati.\nA: Valutazione non esplicitata.\nP: Assume Paracetamolo 500 mg al bisogno.';
        const therapy = { file: 'nota-visita.pdf', kind: 'therapy', values: { drugName: 'Paracetamolo', dosage: '500 mg al bisogno', status: 'active' }, quote };
        assert.deepEqual(await send('mediflow_prepara_dossier', { visitId, scheda, fatti: [] }), { error: 'CF_DA_CONFERMARE' });
        assert.deepEqual(await send('mediflow_aggiorna_visita', { visitId, conferma: physician }), { error: 'CF_CONFERMATO_NON_VALIDO_O_DISCORDANTE' });
        const confirmed = await send('mediflow_aggiorna_visita', { visitId, conferma: cf });
        assert.equal(confirmed.pdf_accettati.length, 1);
        expectStep('sources', 'review_sources');
        assert.match(confirmed.pdf_accettati[0].testo, /Documento sintetico consentito/);
        assert.doesNotMatch(JSON.stringify(confirmed), /DOCUMENTO_DA_ESCLUDERE/);
        assert.deepEqual(await send('mediflow_aggiorna_visita', { visitId, conferma: foreign }), { error: 'CF_CONFERMATO_NON_VALIDO_O_DISCORDANTE' });
        assert.deepEqual(await send('mediflow_deposita_visita', { visitId }), { error: 'DOSSIER_NON_VERIFICATO' });
        assert.deepEqual(await send('mediflow_prepara_dossier', { visitId, scheda, fatti: [{ ...therapy, quote: 'Citazione inventata per la prova.' }] }), { error: 'CITAZIONE_NON_PRESENTE' });
        assert.equal(f.rows().length, 0);
        const dossier = await send('mediflow_prepara_dossier', { visitId, scheda, fatti: [therapy], identita: { nome: 'Qax', cognome: 'Sintetica' } });
        assert.equal(dossier.stato, 'verificato', JSON.stringify(dossier));
        assert.equal(dossier.rifiutati, 0);
        expectStep('verified', 'deposit_visit');
        f.drop();
        const interrupted = await send('mediflow_deposita_visita', { visitId });
        assert.equal(interrupted.error, 'AGENT_HTTP_UNAVAILABLE');
        expectStep('interrupted', 'check_deposit');
        assert.equal(f.rows()[0].status, 'open');
        const receipt = await send('mediflow_riprendi_visita', { visitId });
        assert.equal(receipt.status, 'closed', JSON.stringify(receipt));
        expectStep('deposited', 'review_in_mediflow');
        assert.deepEqual(receipt.proposteInArrivo, { stato: 'da_verificare_in_mediflow', elementi: [{ tipo: 'nota', fonte: 'nota-visita.pdf' }, { tipo: 'terapia', fonte: 'trascrizione-visita.pdf' }] });
        assert.deepEqual(await send('mediflow_deposita_visita', { visitId }), receipt);
        assert.equal(f.rows().length, 1);
        assert.equal(receipt.itemCount, 6);
        const row = f.rows()[0]!;
        const [, iv, encoded] = row.wrappedPrivateKey.split(':');
        const key = await crypto.subtle.importKey('pkcs8', agentBytes(await decryptData(encoded!, iv!, f.masterKey) as string),
            { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
        const anchor = await openAgentItem(key, { mandateRef: row.mandateRef, visitId: row.id, itemId: row.id, kind: 'anchor' }, JSON.parse(row.anchorCiphertext));
        assert.deepEqual(JSON.parse(new TextDecoder().decode(anchor)), { fiscalCode: cf, firstName: 'Qax', lastName: 'Sintetica' });
        assert.ok(f.bodies.every(body => !body.includes('Qax Sintetica') && !body.includes('"firstName"')));
        saveAgentRegistration(f.credentials, { agentRef: f.principal.agentRef, origin: f.origin, token: f.longToken });
        fs.unlinkSync(path.join(f.credentials, f.principal.agentRef + '.json'));
        const opened = await send('mediflow_apri_conferma_visita', { visitId });
        assert.ok(/^[a-f0-9-]{36}$/u.test(opened.reference));
        assert.deepEqual(opened, { reference: opened.reference, status: 'waiting' });
        expectStep('waiting', 'wait_for_review');
        assert.deepEqual(await send('mediflow_esito_conferma_visita', { visitId, reference: opened.reference }), opened);
        assert.doesNotMatch(descriptors(), /\.db(?:-wal|-shm)?(?:\n|$)/u);
        assert.equal(f.pulls(), 1);
        assert.ok(f.bodies.every(body => ![dettato, cf, quote, f.token].some(secret => body.includes(secret))));
        assert.deepEqual(await send('mediflow_aggiorna_visita', { visitId }), { error: 'DEPOSITO_GIA_AVVIATO' });
        assert.equal(fs.statSync(path.join(home, 'visite', visitId, 'trascrizione.txt')).mode & 0o777, 0o600);
    } finally {
        await f.dispose();
    }
});


const syntheticSheet = (plan: string) => '## Nota clinica\nS: Motivo della visita sintetico.\nO: Rilievi non riportati.\nA: Valutazione non esplicitata.\nP: ' + plan;
const dictationTherapy = (quote: string, drugName: string, dosage: string) => ({
    file: 'nota-visita.pdf', kind: 'therapy', values: { drugName, dosage, status: 'active' }, quote,
});
const openAmbulatorio = async (f: Awaited<ReturnType<typeof ambulatorioFixture>>, dettato: string) => {
    const result = await f.send('mediflow_acquisisci_visita', { dettato: `Visita sintetica. CF paziente ${cf}. ${dettato}` });
    assert.equal(result.stato, 'CF stabilito');
    return result.visitId as string;
};

test('the installed Ambulatorio MCP retrieves its registered mandate and deposits after expiration', {
    skip: process.platform === 'win32',
}, async () => {
    const f = await ambulatorioFixture();
    const agentRef = f.principal.agentRef;
    const dettato = `Visita sintetica. CF paziente ${cf}. Controllo senza nuove prescrizioni.`;
    try {
        fs.unlinkSync(path.join(f.credentials, agentRef + '.json'));
        assert.deepEqual(await f.send('mediflow_acquisisci_visita', { dettato }), { error: 'COLLEGA_MEDIFLOW' });
        assert.equal(f.pulls(), 0);
        saveAgentRegistration(f.credentials, { agentRef, origin: f.origin, token: f.longToken });
        const retrieved = await f.send('mediflow_ritira_mandato', { agentRef });
        assert.equal(retrieved.mandateRef, f.mandate.id, JSON.stringify(retrieved));
        assert.ok(!JSON.stringify(retrieved).includes(f.token));
        assert.ok(!JSON.stringify(retrieved).includes(f.longToken));
        const { visitId } = await f.send('mediflow_acquisisci_visita', { dettato });
        const dossier = await f.send('mediflow_prepara_dossier', { visitId, scheda: syntheticSheet('Controllo.'), fatti: [] });
        assert.equal(dossier.stato, 'verificato', JSON.stringify(dossier));
        assert.equal(f.pulls(), 1);
        saveAgentCredential(f.credentials, { agentRef, mandateRef: f.mandate.id, origin: f.origin, token: f.token, expiresAt: Date.now() - 1000 });
        const receipt = await f.send('mediflow_deposita_visita', { visitId });
        assert.equal(receipt.status, 'closed', JSON.stringify(receipt));
        assert.equal(f.pulls(), 2);
        assert.equal(f.rows().length, 1);
    } finally { await f.dispose(); }
});

for (const lead of ['Il coniuge assume', 'Non assume']) {
    test(`Ambulatorio conserva il contesto ${lead} anche se il SOAP omette il passo`, { skip: process.platform === 'win32' }, async () => {
        const f = await ambulatorioFixture();
        try {
            const quote = 'Ramipril 5 mg 1 cp al mattino';
            const visitId = await openAmbulatorio(f, `${lead} ${quote}. Assume Paracetamolo 500 mg al bisogno.`);
            const scheda = syntheticSheet('Rivalutazione al controllo.');
            assert.deepEqual(await f.send('mediflow_prepara_dossier', {
                visitId, scheda, fatti: [dictationTherapy(quote, 'Ramipril', '5 mg 1 cp al mattino')],
            }), { error: 'DOSSIER_VERIFICA_FALLITA' });
            const good = await f.send('mediflow_prepara_dossier', {
                visitId, scheda, fatti: [dictationTherapy('Assume Paracetamolo 500 mg al bisogno.', 'Paracetamolo', '500 mg al bisogno')],
            });
            assert.equal(good.stato, 'verificato');
        } finally { await f.dispose(); }
    });
}

test('Ambulatorio deposita allergie, sospetti e fatti riferiti e rifiuta quelli altrui o negati', { skip: process.platform === 'win32' }, async () => {
    const f = await ambulatorioFixture();
    try {
        const said = {
            allergy: 'La figlia riferisce allergia alla Penicillina con Orticaria moderata.', doubt: 'Sospetta ipertensione arteriosa da confermare.',
            asthma: 'La figlia riferisce asma bronchiale nel paziente.', mother: 'La madre è allergica a Ibuprofene da anni.', denied: 'Nega cardiopatia ischemica in passato.',
        };
        const visitId = await openAmbulatorio(f, Object.values(said).join(' '));
        const scheda = syntheticSheet('Rivalutazione al controllo.'), file = 'trascrizione-visita.pdf';
        for (const fact of [
            { file, kind: 'allergy', values: { substance: 'Ibuprofene' }, quote: said.mother },
            { file, kind: 'allergy', values: { substance: 'Penicillina', reaction: 'Anafilassi' }, quote: said.allergy },
            { file, kind: 'diagnosis', values: { description: 'cardiopatia ischemica' }, quote: said.denied },
        ]) assert.deepEqual(await f.send('mediflow_prepara_dossier', { visitId, scheda, fatti: [fact] }), { error: 'DOSSIER_VERIFICA_FALLITA' }, fact.quote);
        const dossier = await f.send('mediflow_prepara_dossier', { visitId, scheda, fatti: [
            { file, kind: 'allergy', values: { substance: 'Penicillina', reaction: 'Orticaria', severity: 'moderate' }, quote: said.allergy },
            { file, kind: 'diagnosis', values: { description: 'ipertensione arteriosa' }, quote: said.doubt },
            { file, kind: 'diagnosis', values: { description: 'asma bronchiale' }, quote: said.asthma },
        ] });
        assert.equal(dossier.stato, 'verificato', JSON.stringify(dossier));
        assert.equal(dossier.verified, 4);
        const receipt = await f.send('mediflow_deposita_visita', { visitId });
        assert.equal(receipt.status, 'closed', JSON.stringify(receipt));
        assert.deepEqual(receipt.skipped.map((row: { kind: string }) => row.kind), ['allergy']);
        assert.deepEqual(receipt.proposteInArrivo.elementi.map((row: { tipo: string }) => row.tipo), ['nota', 'diagnosi', 'diagnosi']);
    } finally { await f.dispose(); }
});

const dayAhead = (days: number) => { const date = new Date(); date.setDate(date.getDate() + days); return date; };
const localDate = (date: Date) => date.toLocaleDateString('sv');
const spokenDay = (date: Date) => date.toLocaleDateString('it-IT', { day: 'numeric', month: 'long' });
const dictatedCheckup = (quote: string, title: string, date: string, extra = {}) => ({ file: 'trascrizione-visita.pdf', kind: 'checkup', values: { title, date, ...extra }, quote });

for (const allowed of [true, false]) test(`Ambulatorio deposita la visita con un controllo dettato ${allowed ? 'e lo elenca' : 'e lo segnala se il mandato non lo comprende'}`, { skip: process.platform === 'win32' }, async () => {
    const f = await ambulatorioFixture({}, allowed ? VISIT_OPERATIONS : AGENT_OPERATIONS);
    try {
        const soon = dayAhead(30), cardiology = `Prenotata cardiologia il ${spokenDay(soon)}.`, therapy = 'Assume Paracetamolo 500 mg al bisogno.';
        const visitId = await openAmbulatorio(f, `${cardiology} ${therapy}`);
        const dossier = await f.send('mediflow_prepara_dossier', { visitId, scheda: syntheticSheet(cardiology), fatti: [
            dictatedCheckup(cardiology, 'Cardiologia', localDate(soon)), dictationTherapy(therapy, 'Paracetamolo', '500 mg al bisogno'),
        ] });
        assert.equal(dossier.stato, 'verificato', JSON.stringify(dossier));
        assert.deepEqual([dossier.verified, dossier.rifiutati], [3, 0]);
        const receipt = await f.send('mediflow_deposita_visita', { visitId });
        assert.equal(receipt.status, 'closed', JSON.stringify(receipt));
        assert.deepEqual(receipt.skipped?.map((row: { kind: string }) => row.kind), allowed ? undefined : ['checkup']);
        assert.deepEqual(receipt.proposteInArrivo.elementi.map((row: { tipo: string }) => row.tipo), ['nota', ...allowed ? ['controllo'] : [], 'terapia']);
    } finally { await f.dispose(); }
});

test('Ambulatorio dice quale controllo resta nella nota e deposita il resto della visita', { skip: process.platform === 'win32' }, async () => {
    const f = await ambulatorioFixture();
    try {
        const year = new Date().getFullYear() + 3, ahead = dayAhead(40), later = `${year}-01-15`;
        const said = {
            later: `Cardiologia il 15 gennaio del ${year}.`, done: `Ha fatto la visita oculistica il ${spokenDay(dayAhead(-15))}, nella norma.`,
            two: `Diabetologia il ${spokenDay(ahead)} e reumatologia il ${spokenDay(dayAhead(50))}.`, therapy: 'Assume Paracetamolo 500 mg al bisogno.',
        };
        const visitId = await openAmbulatorio(f, Object.values(said).join(' '));
        const prepare = (...fatti: unknown[]) => f.send('mediflow_prepara_dossier', { visitId, scheda: syntheticSheet(said.done), fatti });
        const cardiology = dictatedCheckup(said.later, 'Cardiologia', later), therapy = dictationTherapy(said.therapy, 'Paracetamolo', '500 mg al bisogno');
        const done = dictatedCheckup(said.done, 'visita oculistica', localDate(dayAhead(350))), two = dictatedCheckup(said.two, 'Diabetologia', localDate(ahead));
        assert.deepEqual(await prepare(cardiology, done, therapy, two), { error: 'CONTROLLO_SOLO_IN_NOTA: visita oculistica; Diabetologia' });
        assert.deepEqual(await prepare(dictatedCheckup(said.later, 'Cardiologia', localDate(ahead))), { error: 'CONTROLLO_SOLO_IN_NOTA: Cardiologia' });
        assert.deepEqual(await prepare(done, dictationTherapy(said.therapy, 'Paracetamolo', '5 mg al bisogno')), { error: 'DOSSIER_VERIFICA_FALLITA' });
        const dossier = await prepare(cardiology, therapy);
        assert.equal(dossier.stato, 'verificato', JSON.stringify(dossier));
        assert.equal((await f.send('mediflow_deposita_visita', { visitId })).status, 'closed');
    } finally { await f.dispose(); }
});

test('Ambulatorio rifiuta un controllo disdetto nel dettato', { skip: process.platform === 'win32' }, async () => {
    const f = await ambulatorioFixture();
    try {
        const day = dayAhead(60), said = `Disdetto il controllo oculistico del ${spokenDay(day)}.`;
        const visitId = await openAmbulatorio(f, said);
        assert.deepEqual(await f.send('mediflow_prepara_dossier', { visitId, scheda: syntheticSheet(said), fatti: [dictatedCheckup(said, 'controllo oculistico', localDate(day))] }),
            { error: 'CONTROLLO_SOLO_IN_NOTA: controllo oculistico' });
    } finally { await f.dispose(); }
});

test('Ambulatorio conserva Unicode nella nota PDF e nella citazione', { skip: process.platform === 'win32' }, async () => {
    const f = await ambulatorioFixture();
    try {
        const quote = 'Assume Levotiroxina 25 µg ogni mattina.';
        const note = 'È già presente la misura β ≥ 37 °C.';
        const visitId = await openAmbulatorio(f, quote);
        const dossier = await f.send('mediflow_prepara_dossier', {
            visitId, scheda: syntheticSheet(note), fatti: [dictationTherapy(quote, 'Levotiroxina', '25 µg ogni mattina')],
        });
        assert.equal(dossier.stato, 'verificato', JSON.stringify(dossier));
        const root = path.join(f.home, 'visite', visitId);
        const version = fs.readdirSync(root).find(file => file.startsWith('dossier-'))!;
        const pdfText = (file: string) => spawnSync('pdftotext', ['-layout', path.join(root, version, file), '-'], { encoding: 'utf8' }).stdout;
        assert.ok(pdfText('nota-visita.pdf').includes(note));
        assert.ok(pdfText('trascrizione-visita.pdf').includes(quote));
    } finally { await f.dispose(); }
});

test('Ambulatorio registra una correzione dettata sulla stessa visita e deposita una sola versione', { skip: process.platform === 'win32' }, async () => {
    const f = await ambulatorioFixture();
    try {
        const original = 'Assume Paracetamolo 500 mg al bisogno.';
        const corrected = 'Assume Ibuprofene 200 mg al bisogno.';
        const diagnosis = 'Diagnosi sintetica rinite allergica ICD-10 J30.9.';
        const visitId = await openAmbulatorio(f, original);
        const before = await f.send('mediflow_prepara_dossier', {
            visitId, scheda: syntheticSheet(original), fatti: [dictationTherapy(original, 'Paracetamolo', '500 mg al bisogno')],
        });
        assert.equal(before.stato, 'verificato');
        const correzione = `Correggi la terapia e la diagnosi. ${corrected} ${diagnosis}`;
        const correction = await f.send('mediflow_correggi_visita', { visitId, correzione });
        assert.deepEqual(correction, { visitId, stato: 'correzione_salvata', revisione: 1 });
        assert.deepEqual(await f.send('mediflow_correggi_visita', { visitId, correzione }), correction);
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId }), { error: 'DOSSIER_NON_VERIFICATO' });
        const after = await f.send('mediflow_prepara_dossier', {
            visitId, scheda: syntheticSheet(corrected), fatti: [
                dictationTherapy(corrected, 'Ibuprofene', '200 mg al bisogno'),
                { file: 'nota-visita.pdf', kind: 'diagnosis', values: { description: 'rinite allergica', code: 'J30.9', system: 'ICD-10' }, quote: diagnosis },
            ],
        });
        assert.equal(after.stato, 'verificato', JSON.stringify(after));
        const receipt = await f.send('mediflow_deposita_visita', { visitId });
        assert.equal(receipt.status, 'closed');
        assert.deepEqual(await f.send('mediflow_riprendi_visita', { visitId }), receipt);
        assert.equal(f.rows().length, 1);
        const row = f.rows()[0];
        const [,, encoded] = row.wrappedPrivateKey.split(':');
        const key = await crypto.subtle.importKey('pkcs8', agentBytes(await decryptData(encoded, row.wrappedPrivateKey.split(':')[1], f.masterKey) as string),
            { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
        const items = JSON.parse(row.itemsCiphertext);
        const decode = async (kind: string) => {
            const item = items.find((entry: { kind: string }) => entry.kind === kind);
            return JSON.parse(new TextDecoder().decode(await openAgentItem(key,
                { mandateRef: row.mandateRef, visitId, itemId: item.id, kind: item.kind }, item.envelope)));
        };
        assert.equal(items.filter((item: { kind: string }) => item.kind === 'therapy').length, 1);
        assert.deepEqual((await decode('therapy')).values, { drugName: 'Ibuprofene', dosage: '200 mg al bisogno', status: 'active' });
        assert.equal((await decode('diagnosis')).values.code, 'J30.9');
        const { text } = await decode('transcription');
        assert.match(text, /Paracetamolo 500 mg/);
        assert.equal(text.split(correzione).length, 2);
        const root = path.join(f.home, 'visite', visitId);
        assert.doesNotMatch(fs.readFileSync(path.join(root, 'trascrizione.txt'), 'utf8'), /Ibuprofene/);
        assert.equal(fs.readdirSync(root).filter(file => file.startsWith('dossier-')).length, 2);
        assert.deepEqual(await f.send('mediflow_correggi_visita', { visitId, correzione: 'Correggi ancora.' }), { error: 'DEPOSITO_GIA_AVVIATO' });
    } finally { await f.dispose(); }
});

const verifiedAmbulatorioVisit = async (f: Awaited<ReturnType<typeof ambulatorioFixture>>) => {
    const visitId = await openAmbulatorio(f, 'Controllo senza nuove prescrizioni.');
    const dossier = await f.send('mediflow_prepara_dossier', { visitId, scheda: syntheticSheet('Controllo.'), fatti: [] });
    assert.equal(dossier.stato, 'verificato', JSON.stringify(dossier));
    return { visitId, plan: path.join(f.credentials, 'visit-' + visitId + '.json') };
};

test('Ambulatorio deposita dopo il rinnovo la stessa visita mai aperta col mandato precedente', { skip: process.platform === 'win32' }, async () => {
    const f = await ambulatorioFixture();
    try {
        const { visitId, plan } = await verifiedAmbulatorioVisit(f);
        f.deny();
        assert.equal((await f.send('mediflow_deposita_visita', { visitId })).error, 'AGENT_ACCESS_DENIED');
        const original = fs.readFileSync(plan);
        const next = renew(f, 'openai');
        f.allow();
        assert.deepEqual(await f.send('mediflow_riprendi_visita', { visitId }), { error: 'AGENT_STATE_INVALID', status: 409, visitId });
        const contexts = f.contexts();
        const receipt = await f.send('mediflow_deposita_visita', { visitId });
        assert.equal(receipt.status, 'closed', JSON.stringify(receipt));
        assert.equal(receipt.mandateRef, next.id);
        assert.equal(f.contexts() - contexts, 1);
        assert.deepEqual(await f.send('mediflow_riprendi_visita', { visitId }), receipt);
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId }), receipt);
        assert.deepEqual(fs.readFileSync(plan), original);
        assert.equal(f.rows().length, 1);
    } finally { await f.dispose(); }
});

test('Ambulatorio conserva ogni piano dopo due rinnovi e chiude solo la visita mai aperta', { skip: process.platform === 'win32' }, async () => {
    const f = await ambulatorioFixture();
    try {
        const { visitId, plan } = await verifiedAmbulatorioVisit(f);
        const deposit = () => f.send('mediflow_deposita_visita', { visitId });
        const resume = () => f.send('mediflow_riprendi_visita', { visitId });
        const renewals = () => fs.readdirSync(f.credentials).filter(name => name.startsWith('renewal-'));
        f.deny();
        assert.equal((await deposit()).error, 'AGENT_ACCESS_DENIED');
        const original = fs.readFileSync(plan);
        const second = renew(f, 'openai');
        assert.equal((await deposit()).error, 'AGENT_ACCESS_DENIED');
        assert.equal(renewals().length, 1);
        const file = path.join(f.credentials, renewals()[0] ?? '');
        const intermediate = fs.readFileSync(file);
        assert.equal(JSON.parse(intermediate.toString()).mandateRef, second.id);
        assert.equal(f.rows().length, 0);
        const third = renew(f, 'openai');
        f.allow();
        assert.deepEqual(await resume(), { error: 'AGENT_STATE_INVALID', status: 409, visitId });
        const receipt = await deposit();
        assert.equal(receipt.status, 'closed', JSON.stringify(receipt));
        assert.equal(receipt.mandateRef, third.id);
        assert.equal(receipt.visitId, visitId);
        assert.deepEqual(await resume(), receipt);
        assert.deepEqual(await deposit(), receipt);
        assert.equal(renewals().length, 2);
        assert.deepEqual(fs.readFileSync(file), intermediate);
        assert.deepEqual(fs.readFileSync(plan), original);
        assert.equal(f.rows().length, 1);
    } finally { await f.dispose(); }
});

test('Ambulatorio conserva il piano di una visita già aperta col mandato precedente e indica la visita', { skip: process.platform === 'win32' }, async () => {
    const f = await ambulatorioFixture();
    try {
        const { visitId, plan } = await verifiedAmbulatorioVisit(f);
        f.drop();
        assert.equal((await f.send('mediflow_deposita_visita', { visitId })).error, 'AGENT_HTTP_UNAVAILABLE');
        const original = fs.readFileSync(plan), archived = f.rows();
        assert.equal(archived[0]?.status, 'open');
        renew(f, 'openai');
        const outcome = { error: 'VISITA_APERTA_COL_MANDATO_PRECEDENTE', visitId };
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId }), outcome);
        assert.deepEqual(await f.send('mediflow_riprendi_visita', { visitId }), outcome);
        assert.deepEqual(fs.readFileSync(plan), original);
        assert.deepEqual(f.rows(), archived);
    } finally { await f.dispose(); }
});

test('Ambulatorio spedisce le buste con il contesto controllato anche se il mandato cambia prima del deposito', { skip: process.platform === 'win32' }, async () => {
    const f = await ambulatorioFixture();
    try {
        const { visitId } = await verifiedAmbulatorioVisit(f);
        saveAgentRegistration(f.credentials, { agentRef: f.principal.agentRef, origin: f.origin, token: f.longToken });
        const contexts = f.contexts();
        f.afterContext(() => { renew(f, 'local'); f.rotate('mfa_' + 'Z'.repeat(43)); });
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId }), { error: 'AGENT_ACCESS_DENIED', status: 401, visitId });
        assert.equal(f.contexts() - contexts, 1);
        assert.equal(f.rows().length, 0);
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId }), { error: 'MANDATO_CODEX_NON_AUTORIZZATO' });
        assert.equal(f.rows().length, 0);
    } finally { await f.dispose(); }
});

test('Ambulatorio non invia gli elementi se la ricevuta di apertura indica un fornitore o un permesso diverso', { skip: process.platform === 'win32' }, async () => {
    const f = await ambulatorioFixture();
    try {
        const { visitId } = await verifiedAmbulatorioVisit(f);
        for (const mismatch of [{ modelProvider: 'local' }, { allowsClinicalEgress: false }]) {
            f.onOpen(mismatch);
            const result = await f.send('mediflow_deposita_visita', { visitId });
            assert.deepEqual(result, { error: 'AGENT_HTTP_UNAVAILABLE', visitId });
            assert.equal(f.rows()[0]?.status, 'open');
            assert.ok(f.events.every(operation => operation === 'visita.apri'));
        }
        f.onOpen({});
        assert.equal((await f.send('mediflow_riprendi_visita', { visitId })).status, 'closed');
    } finally { await f.dispose(); }
});

test('Ambulatorio verifica i permessi di tutte le buste prima di riprendere la visita', { skip: process.platform === 'win32' }, async () => {
    const f = await ambulatorioFixture();
    try {
        const { visitId } = await verifiedAmbulatorioVisit(f);
        f.drop('visita.apri');
        assert.equal((await f.send('mediflow_deposita_visita', { visitId })).error, 'AGENT_HTTP_UNAVAILABLE');
        f.scope();
        const result = await f.send('mediflow_riprendi_visita', { visitId });
        assert.equal(result.error, 'AGENT_ACCESS_DENIED');
        assert.deepEqual(f.events, ['visita.apri']);
        assert.deepEqual(JSON.parse(f.rows()[0]?.itemsCiphertext ?? 'null'), []);
    } finally { await f.dispose(); }
});

for (const allowed of [true, false]) test('allergia, permesso e ripresa ' + allowed, async () => {
    const f = await fixture('local', allowed ? [...AGENT_OPERATIONS, 'visita.proponi.allergia'] : undefined);
    try {
        const source = f.extraction.sources[0]!;
        const allergy = { kind: 'allergy', values: { substance: 'Polline' }, quote: 'Allergia al polline' };
        const injected = { ...allergy, values: { ...allergy.values, attribution: 'patient' } };
        fs.writeFileSync(f.file, JSON.stringify({ ...f.extraction, sources: [{ ...source, facts: [injected] }] }));
        assert.throws(() => prepareAgentVisit(f.mandate.publicKey, f.principal.agentRef, f.mandate.id, f.file, cf), /AGENT_INPUT_INVALID/);
        fs.writeFileSync(f.file, JSON.stringify({ ...f.extraction, sources: [{ ...source, facts: [...source.facts, allergy] }] }));
        const id = randomUUID();
        f.drop(allowed ? 'visita.proponi.allergia' : 'visita.nota');
        await assert.rejects(prepareAndDepositAgentVisit(f.credentials, f.principal.agentRef, f.file, cf, undefined, id));
        const resumed = await resumeAgentVisit(f.credentials, f.principal.agentRef, id);
        assert.equal(resumed.itemCount, allowed ? 7 : 6);
        assert.deepEqual('skipped' in resumed ? resumed.skipped : [], allowed ? [] : [{ kind: 'allergy', position: 2, operation: 'visita.proponi.allergia' }]);
        assert.deepEqual(await resumeAgentVisit(f.credentials, f.principal.agentRef, id), resumed);
        assert.equal(f.rows().length, 1);
    } finally { await f.cleanup(); }
});

test('dopo il gesto lo stesso client deposita le allergie senza ripetere le visite di prima', async () => {
    const f = await fixture('openai');
    const registrations = createAgentRegistrationStore(f.database, () => f.mandate.createdAt);
    try {
        const source = f.extraction.sources[0]!;
        const allergy = { kind: 'allergy', values: { substance: 'Polline' }, quote: 'Allergia al polline' };
        fs.writeFileSync(f.file, JSON.stringify({ ...f.extraction, sources: [{ ...source, facts: [...source.facts, allergy] }] }));
        const pair = f.pairings.request('Synthetic registered agent', [...AGENT_OPERATIONS]);
        f.pairings.approve(pair.request.id, pair.request.code, f.mandate.id, f.actorRef, f.generation, true);
        const registered = f.run(() => registrations.registrationCredential(pair.request.id, pair.claim)) ?? assert.fail();
        const serve = () => {
            const { token, mandateRef } = registrations.retrieve(registered.token);
            const principal = f.run(() => registrations.principal(token)) ?? assert.fail();
            Object.assign(f.principal, principal);
            f.mandate.id = mandateRef;
            f.scope(principal.operations);
            f.rotate(token);
        };
        registrations.renew(f.actorRef, f.generation, 'sblocco');
        serve();
        const agentRef = f.principal.agentRef;
        saveAgentRegistration(f.credentials, { agentRef, origin: f.origin, token: f.longToken });
        const kept = readAgentRegistration(f.credentials, agentRef);
        const deposit = (visitId: string) => prepareAndDepositAgentVisit(f.credentials, agentRef, f.file, cf, undefined, visitId);
        const omitted = [{ kind: 'allergy', position: 2, operation: 'visita.proponi.allergia' }];

        const closedBefore = randomUUID(), interrupted = randomUUID();
        const before = await deposit(closedBefore);
        assert.deepEqual([before.itemCount, 'skipped' in before && before.skipped], [6, omitted]);
        f.afterNote(() => {
            f.afterNote(() => {});
            registrations.extend(agentRef, f.actorRef, f.generation, 'gesto', ['visita.proponi.allergia']);
            serve();
        });
        await assert.rejects(deposit(interrupted), { code: 'AGENT_ACCESS_DENIED', status: 401, visitId: interrupted });

        const earlier = f.rows(), pulls = f.pulls();
        assert.deepEqual(Object.fromEntries(earlier.map(row => [row.id, row.status])), { [closedBefore]: 'closed', [interrupted]: 'open' });
        const after = await deposit(randomUUID());
        assert.equal(f.pulls() - pulls, 1);
        assert.deepEqual(readAgentRegistration(f.credentials, agentRef), kept);
        assert.deepEqual([after.agentRef, after.status, after.itemCount, 'skipped' in after], [agentRef, 'closed', 7, false]);
        assert.notEqual(after.mandateRef, before.mandateRef);
        for (const visitId of [closedBefore, interrupted]) await assert.rejects(deposit(visitId), AgentVisitOpenedUnderPreviousMandate);
        assert.deepEqual(f.rows().filter(row => row.id !== after.visitId), earlier);
        assert.equal(f.rows().length, 3);
    } finally { await f.cleanup(); }
});
