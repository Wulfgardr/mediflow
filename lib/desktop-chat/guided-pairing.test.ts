import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAgentPairingStore } from '../agent-pairing-store';
import { packageDesktopChat, verifyDesktopChatDelivery } from '../../scripts/package-desktop-chat.mjs';
import { desktopChatFixture } from './stdio.test-support.ts';

test('la procedura per ciascuna app mostra il codice locale, non cambia l’altra e richiede conferma per sostituire', { skip: process.platform === 'win32', timeout: 120000 }, async t => {
    const fixture = await desktopChatFixture(t);
    const work = realpathSync(mkdtempSync(path.join(tmpdir(), 'chat guidata ')));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    const directory = path.join(work, 'Consegna chat');
    const delivery = await packageDesktopChat(directory, realpathSync(fixture.root), { admit: () => 'a'.repeat(40) });
    const credentials = fixture.env.MEDIFLOW_DESKTOP_CREDENTIALS;
    const pending = () => createAgentPairingStore(fixture.database).pending();
    const port = new URL(fixture.origin).port;
    const session = (command: string, lines: string) => new Promise<string>((resolve, reject) => {
        const child = execFile(command, [], { cwd: work, timeout: 15000, env: { NODE_ENV: 'test', HOME: path.join(work, 'test'), MEDIFLOW_DESKTOP_CREDENTIALS: credentials } },
            (error, stdout, stderr) => error ? reject(error) : stderr ? reject(new Error('Output inatteso')) : resolve(stdout));
        child.stdin!.end(lines);
    });
    for (const [label, provider, host] of [['Codex in ChatGPT', 'openai', 'chatgpt_codex_local'], ['Claude Desktop', 'anthropic', 'claude_desktop']] as const) {
        const command = path.join(directory, 'Collega ' + label + '.command');
        assert.equal(statSync(command).mode & 0o777, 0o755);
        assert.equal(verifyDesktopChatDelivery(directory).fingerprint, delivery.fingerprint);
        for (const invalid of ['', '0', '65536', 'http://127.0.0.1:' + port, port + '/scheda', port + '; pwd']) {
            const refused = await session(command, invalid + '\n');
            assert.match(refused, /Annullato|Porta non valida/u);
            assert.equal(pending().length, 0);
        }
        const output = await session(command, port + '\n');
        assert.ok(output.includes(label));
        const [request] = pending();
        assert.ok(request);
        assert.equal(request.name, label); assert.ok(output.includes(request.code));
        assert.match(output, /Impostazioni → Assistenti collegati/u); assert.match(output, /Aggiorna/u);
        assert.ok(!output.includes(request.id));
        assert.doesNotMatch(output, /claim|token|agentRef|credential|http:|https:|\/Users\//iu);
        fixture.approve(provider, request.id, request.code);
        const link = path.join(credentials, host, delivery.fingerprint, 'link.json');
        const before = readFileSync(link);
        const canceled = await session(command, port + '\nno\n');
        assert.match(canceled, /SOSTITUISCI/u); assert.match(canceled, /Annullato/u);
        assert.deepEqual(readFileSync(link), before); assert.equal(pending().length, 0);
    }
    const command = path.join(directory, 'Collega Claude Desktop.command');
    const unchanged = path.join(credentials, 'chatgpt_codex_local', delivery.fingerprint, 'link.json');
    const previous = readFileSync(unchanged);
    const changed = await session(command, port + '\nSOSTITUISCI\n');
    const requests = pending();
    assert.equal(requests.length, 1);
    assert.ok(requests[0] && changed.includes(requests[0].code));
    assert.deepEqual(readFileSync(unchanged), previous);
    appendFileSync(command, '\n');
    assert.throws(() => verifyDesktopChatDelivery(directory));
});
