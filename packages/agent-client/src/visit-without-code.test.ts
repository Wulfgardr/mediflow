import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { agentCommandFailure, executeAgentCommand, parseAgentCommand } from './commands';
import { prepareAgentVisit } from './visit-client';
import { agentBytes, openAgentItem } from '../../../lib/agent-cassette-crypto';
import { decryptData } from '../../../lib/security/security';
import { readAgentCassetteIndex } from '../../../lib/agent-cassette-store';
import { cf, fixture, sentinel } from './ambulatorio.test-support.ts';

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function cli(f: Fixture, args: string[], input?: string) {
    const child = spawn(process.execPath, ['scripts/run-strip-types.mjs', 'packages/agent-client/src/cli.ts', ...args, '--credenziali', f.credentials],
        { env: { ...process.env, MEDIFLOW_DATA_DIR: path.join(f.root, 'unused-clinical') }, timeout: 15000 });
    child.stdin.end(input);
    let stdout = '', stderr = '';
    child.stdout.on('data', bytes => { stdout += bytes; });
    child.stderr.on('data', bytes => { stderr += bytes; });
    const code = await new Promise<number | null>(resolve => child.once('close', resolve));
    return { code, stdout, answer: JSON.parse(stdout || stderr) };
}
const written = (f: Fixture, name: string, text: string) => { const file = path.join(f.files, name); fs.writeFileSync(file, text); return file; };
const verb = (f: Fixture, visitId: string, extra: string[]) => ['deposita-senza-codice', '--agente', f.principal.agentRef, '--visita', visitId, ...extra];
const waiting = (f: Fixture) => readAgentCassetteIndex(f.database, f.principal.actorRef, null).visits.map(({ id }) => id);
async function opened(f: Fixture, visitId: string) {
    const row = f.rows().find(({ id }) => id === visitId)!, [, iv, wrapped] = row.wrappedPrivateKey.split(':');
    assert.ok(iv && wrapped);
    const privateKey = await decryptData(wrapped, iv, f.masterKey);
    assert.ok(typeof privateKey === 'string');
    const privateBytes = agentBytes(privateKey);
    const key = await crypto.subtle.importKey('pkcs8', privateBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    privateBytes.fill(0);
    const read = async (itemId: string, kind: 'anchor' | 'note' | 'transcription', envelope: Parameters<typeof openAgentItem>[2]) =>
        JSON.parse(new TextDecoder().decode(await openAgentItem(key, { mandateRef: row.mandateRef, visitId, itemId, kind }, envelope)));
    const items: { id: string; kind: 'note' | 'transcription'; envelope: Parameters<typeof openAgentItem>[2]; documentHash: null }[] = JSON.parse(row.itemsCiphertext);
    return { anchor: await read(visitId, 'anchor', JSON.parse(row.anchorCiphertext)),
        items: await Promise.all(items.map(async ({ id, kind, envelope, documentHash }) => [kind, await read(id, kind, envelope), documentHash])) };
}

test('la riga di comando deposita nota e trascrizione senza codice, con la data della visita', async t => {
    const f = await fixture(); t.after(() => f.cleanup());
    const note = written(f, 'nota.txt', 'S: tosse.\n'), transcription = written(f, 'dettato.TXT', `Paziente Xdemo Zcase. ${sentinel}`), visitId = randomUUID();
    const { code, stdout, answer } = await cli(f, verb(f, visitId, ['--data', '2026-12-07', '--nota', note, '--trascrizione', transcription]));
    assert.deepEqual([code, answer.status, answer.visitId, answer.itemCount], [0, 'closed', visitId, 2]);
    assert.deepEqual(await opened(f, visitId), { anchor: { identifierType: 'none' }, items: [
        ['note', { text: 'S: tosse.\n', date: '2026-12-07' }, null], ['transcription', { text: `Paziente Xdemo Zcase. ${sentinel}`, date: '2026-12-07' }, null]] });
    for (const said of [stdout, ...f.bodies, fs.readFileSync(path.join(f.credentials, `visit-${visitId}.json`), 'utf8')]) assert.doesNotMatch(said, new RegExp(`${sentinel}|Zcase|tosse|${f.token}`, 'u'));
});

test('lo stesso deposito ripetuto non fa copie, uno diverso con la stessa visita è rifiutato', async t => {
    const f = await fixture(); t.after(() => f.cleanup());
    const transcription = written(f, 'dettato.txt', 'Paziente Xdemo Zcase.'), other = written(f, 'altro.txt', 'Paziente Xone Zsample.'), visitId = randomUUID();
    const first = await cli(f, verb(f, visitId, ['--data', '2026-12-07', '--trascrizione', transcription])), row = f.rows();
    assert.equal(first.code, 0);
    assert.deepEqual((await cli(f, verb(f, visitId, ['--data', '2026-12-07', '--trascrizione', transcription]))).answer, first.answer);
    for (const changed of [['--data', '2026-12-08', '--trascrizione', transcription], ['--data', '2026-12-07', '--trascrizione', other], ['--data', '2026-12-07', '--nota', transcription],
        ['--data', '2026-12-07', '--trascrizione', transcription, '--nota', other], ['--data', '2026-12-07', '--trascrizione', transcription, '--sostituisce', randomUUID()]]) {
        assert.deepEqual((await cli(f, verb(f, visitId, changed))).answer, { error: 'AGENT_STATE_INVALID', status: 409, visitId }, changed.join(' '));
    }
    assert.deepEqual(f.rows(), row);
    assert.deepEqual((await cli(f, ['riprendi', '--agente', f.principal.agentRef, '--visita', visitId])).answer, first.answer);
});

test('una visita senza codice si sostituisce con una che ha il codice, e viceversa', async t => {
    const f = await fixture(); t.after(() => f.cleanup());
    const transcription = written(f, 'dettato.txt', 'Paziente Xdemo Zcase.'), [unnamed, coded, again] = [randomUUID(), randomUUID(), randomUUID()];
    assert.equal((await cli(f, verb(f, unnamed, ['--data', '2026-12-07', '--trascrizione', transcription]))).code, 0);
    assert.equal((await cli(f, ['deposita', '--agente', f.principal.agentRef, '--estrazione', f.file, '--cf', '-', '--visita', coded, '--sostituisce', unnamed], cf)).code, 0);
    assert.deepEqual(waiting(f), [coded]);
    assert.equal((await cli(f, verb(f, again, ['--data', '2026-12-07', '--trascrizione', transcription, '--sostituisce', coded]))).code, 0);
    assert.deepEqual(waiting(f), [again]);
});

test('senza annuncio nel contesto la visita non si apre e il comando dice di aggiornare MediFlow', async t => {
    const f = await fixture(); t.after(() => f.cleanup());
    const transcription = written(f, 'dettato.txt', 'Paziente Xdemo Zcase.'), saved = fs.readdirSync(f.credentials);
    for (const identityTypes of [undefined, ['cf'], null, {}]) {
        f.identities(identityTypes);
        const { code, answer } = await cli(f, verb(f, randomUUID(), ['--data', '2026-12-07', '--trascrizione', transcription]));
        assert.deepEqual([code, answer], [1, { error: 'AGENT_READER_OUTDATED', message: 'Aggiorna MediFlow' }]);
    }
    assert.deepEqual([f.bodies, f.rows(), fs.readdirSync(f.credentials)], [[], [], saved]);
});

test('data mancante, inventata o futura, testo vuoto o file diverso da un testo: nessun deposito', async t => {
    const f = await fixture(); t.after(() => f.cleanup());
    const text = written(f, 'dettato.txt', 'Paziente Xdemo Zcase.'), blank = written(f, 'vuoto.txt', ' \n\t'), empty = written(f, 'niente.txt', ''), pdf = path.join(f.files, 'nota-visita.pdf');
    const tomorrow = new Date(Date.now() + 172_800_000).toISOString().slice(0, 10);
    const run = async (extra: string[]) => {
        try { return await executeAgentCommand(parseAgentCommand(verb(f, randomUUID(), extra)).command, f.credentials); }
        catch (error) { return agentCommandFailure(error); }
    };
    for (const extra of [['--trascrizione', text], ['--data', '2026-02-30', '--trascrizione', text], ['--data', '07/12/2026', '--trascrizione', text], ['--data', tomorrow, '--trascrizione', text],
        ['--data', '2026-12-07'], ['--data', '2026-12-07', '--trascrizione', blank], ['--data', '2026-12-07', '--trascrizione', text, '--nota', blank], ['--data', '2026-12-07', '--nota', pdf],
        ['--data', '2026-12-07', '--trascrizione', text, '--cf', cf], ['--data', '2026-12-07', '--trascrizione', text, '--estrazione', f.file]]) {
        assert.deepEqual(await run(extra), { error: 'AGENT_INPUT_INVALID' }, extra.join(' '));
    }
    assert.deepEqual(await run(['--data', '2026-12-07', '--nota', empty]), { error: 'AGENT_FILE_INVALID' });
    assert.deepEqual([f.bodies, f.rows()], [[], []]);
});

test('un deposito con codice conserva impronte, voci e àncora, e senza codice da stdin non parte', async t => {
    const f = await fixture(); t.after(() => f.cleanup());
    const id = (letter: string) => `00000000-0000-4000-8000-${letter.repeat(12)}`, [agentRef, mandateRef, visitId, replaces] = [id('a'), id('b'), id('c'), id('d')];
    const plans = [undefined, replaces].map(replaced => prepareAgentVisit(f.mandate.publicKey, agentRef, mandateRef, f.file, cf, f.transcription, visitId, replaced));
    assert.deepEqual(plans.map(({ inputFingerprint, contentFingerprint }) => [inputFingerprint, contentFingerprint]), [
        ['b830cab80e7fe909609865cf68f36d0ba29391c853ec4974b7eb4d4274d91f15', 'aea010db89e525336239efc13285728accc332e2ec44739f1134b96218b10d7f'],
        ['aceaa40cb4c5090260c4c013caed06123ba60e9c14ab5b7d34a98a5c47000513', '1136ff67175eb82e74d27dfdbab9ff006c60e640d3152e6fd249d1a8ab2a0af2'],
    ]);
    assert.deepEqual(Object.keys(plans[1]!), ['version', 'inputFingerprint', 'contentFingerprint', 'replaces', 'agentRef', 'mandateRef', 'visitId', 'anchor', 'items']);
    assert.ok(!('replaces' in plans[0]!));
    for (const item of plans[0]!.items) assert.deepEqual(Object.keys(item), ['id', 'kind', 'envelope', 'byteLength', 'documentHash']);
    assert.deepEqual((await cli(f, ['deposita', '--agente', f.principal.agentRef, '--estrazione', f.file, '--cf', '-', '--visita', visitId], '')).answer, { error: 'AGENT_INPUT_INVALID' });
    assert.deepEqual(f.bodies, []);
});
