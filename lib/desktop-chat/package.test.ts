import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { unzipSync } from 'fflate';
import { createAgentMandateStore } from '../agent-mandate-store';
import { confirmDesktopRequest, previewDesktopRequest } from '../security/desktop-chat-owner-port';
import { admittedDesktopRevision, packageDesktopChat, verifyDesktopChatDelivery } from '../../scripts/package-desktop-chat.mjs';
import { CARD_MIME_TYPE, CARD_URI } from '../../plugins/mediflow-desktop/src/card-resource.mjs';
import { desktopChatFixture, stdioClient } from './stdio.test-support.ts';

const posix = { skip: process.platform === 'win32' };
const plugin = (file: string) => JSON.parse(readFileSync(new URL('../../plugins/mediflow-desktop/' + file, import.meta.url), 'utf8'));
const TOOLS = ['mediflow_apri', 'mediflow_bozza_visita', 'mediflow_leggi', 'mediflow_proponi', 'mediflow_richiedi'];
const UNAVAILABLE = 'Collegamento a MediFlow non disponibile.\n';
const revisions = { first: 'a'.repeat(40), second: 'b'.repeat(40) };

function workspace(t: TestContext) {
    const work = realpathSync(mkdtempSync(path.join(tmpdir(), 'desktop package ')));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    mkdirSync(path.join(work, 'data'));
    return work;
}

function installExtension(archive: string, directory: string) {
    for (const [file, bytes] of Object.entries(unzipSync(readFileSync(archive)))) {
        mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
        writeFileSync(path.join(directory, file), bytes, { flag: 'wx' });
    }
    const { command, args } = JSON.parse(readFileSync(path.join(directory, 'manifest.json'), 'utf8')).server.mcp_config;
    return { command: command as string, args: (args as string[]).map(value => value.replace('${__dirname}', directory)) };
}

function tree(directory: string, prefix = ''): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
        ? tree(path.join(directory, entry.name), prefix + entry.name + '/') : [prefix + entry.name]).sort();
}

test('portable, Claude and Codex manifests describe one package and the catalog the server really serves', () => {
    const portable = plugin('plugin.json'), claude = plugin('claude/manifest.json'), mcp = plugin('mcp.json');
    for (const key of ['name', 'version', 'description', 'author']) assert.deepEqual(claude[key], portable[key]);
    assert.deepEqual(Object.keys(claude), ['manifest_version', 'name', 'display_name', 'version', 'description', 'author', 'repository', 'server', 'tools', 'compatibility']);
    assert.equal(claude.manifest_version, '0.3');
    assert.match(claude.version, /^\d+\.\d+\.\d+$/u);
    assert.deepEqual(claude.server, { type: 'node', entry_point: 'server/launch.mjs',
        mcp_config: { command: 'node', args: ['${__dirname}/server/launch.mjs', 'stdio', 'claude_desktop'], env: {} } });
    assert.deepEqual(claude.tools.map((tool: { name: string }) => tool.name).sort(), TOOLS);
    assert.deepEqual(claude.compatibility, { platforms: ['darwin'], runtimes: { node: '>=24.0.0 <25.0.0' } });
    assert.equal(claude.user_config, undefined);
    assert.deepEqual(mcp.mcpServers, { 'mediflow-desktop': { type: 'stdio', command: './bin/mediflow-desktop', args: ['stdio', 'chatgpt_codex_local'] } });
});

test('the package is reproducible, verifies its own bytes and carries no key, identity or legacy intake', posix, async t => {
    const work = workspace(t), data = path.join(work, 'data');
    const options = { admit: () => revisions.first };
    const first = await packageDesktopChat(path.join(work, 'one'), data, options);
    await assert.rejects(packageDesktopChat(path.join(work, 'one'), data, options));
    await assert.rejects(packageDesktopChat('relative', data, options));
    await assert.rejects(packageDesktopChat(path.join(work, 'missing data'), path.join(work, 'absent'), options));
    assert.throws(() => admittedDesktopRevision(work));
    await assert.rejects(packageDesktopChat(path.join(work, 'unadmitted'), data, { sourceRoot: work }));
    assert.equal(existsSync(path.join(work, 'unadmitted')), false);

    const again = path.join(work, 'two');
    mkdirSync(again);
    const second = await packageDesktopChat(path.join(again, 'one'), data, options);
    assert.deepEqual([second.version, second.revision, second.fingerprint], [first.version, first.revision, first.fingerprint]);
    assert.deepEqual(readFileSync(second.mcpb), readFileSync(first.mcpb));
    assert.deepEqual(readFileSync(path.join(again, 'one/mediflow-desktop.ledger.json')), readFileSync(path.join(work, 'one/mediflow-desktop.ledger.json')));
    const identity = { version: plugin('plugin.json').version, revision: revisions.first, fingerprint: first.fingerprint };
    assert.deepEqual(verifyDesktopChatDelivery(path.join(work, 'one')), identity);
    assert.notEqual((await packageDesktopChat(path.join(work, 'other revision'), data, { admit: () => revisions.second })).fingerprint, first.fingerprint);

    const server = ['card.html', 'card.mjs', 'desktop-chat-child.mjs', 'launch.mjs', 'ledger.json', 'runtime.json', 'transport.mjs'];
    const archive = unzipSync(readFileSync(first.mcpb));
    assert.deepEqual(Object.keys(archive).sort(), ['manifest.json', ...server.map(file => 'server/' + file)]);
    const codex = path.join(first.codexMarketplace, 'plugins/mediflow-desktop');
    assert.deepEqual(tree(first.codexMarketplace), ['.agents/plugins/marketplace.json', ...['.codex-plugin/plugin.json', '.mcp.json', 'bin/mediflow-desktop',
        ...server.map(file => 'server/' + file)].map(file => 'plugins/mediflow-desktop/' + file)].sort());
    const entry = (file: string) => {
        const bytes = archive[file];
        assert.ok(bytes, file);
        return Buffer.from(bytes);
    };
    for (const file of server) assert.deepEqual(readFileSync(path.join(codex, 'server', file)), entry('server/' + file), file);
    assert.equal(statSync(path.join(codex, 'bin/mediflow-desktop')).mode & 0o777, 0o755);
    const manifest = JSON.parse(entry('manifest.json').toString()), template = plugin('claude/manifest.json');
    template.server.mcp_config.command = realpathSync(process.execPath);
    assert.deepEqual(manifest, template);
    assert.deepEqual(JSON.parse(entry('server/runtime.json').toString()),
        { schemaVersion: 1, nodePath: realpathSync(process.execPath), sourceRoot: realpathSync('.'), revision: revisions.first, dataDir: data });
    assert.equal(JSON.parse(readFileSync(path.join(codex, '.codex-plugin/plugin.json'), 'utf8')).mcpServers, './.mcp.json');

    for (const [file, bytes] of Object.entries(archive)) {
        const text = Buffer.from(bytes).toString();
        assert.doesNotMatch(text, /identity_pending|review_sources|prepare_visit|approve_pairing|retrieve_mandate/u, file);
        assert.doesNotMatch(text, /mf[ar]_[A-Za-z0-9_-]{43}|-----BEGIN|fiscalCode|taxCode|tax_code|codice_fiscale|dossier|mediflow_(?:acquisisci|deposita|collega)|\.registration\.json"/iu, file);
        if (!['manifest.json', 'server/runtime.json'].includes(file)) for (const local of [homedir(), work, realpathSync('.')]) assert.equal(text.includes(local), false, file);
    }

    const installed = path.join(work, 'installed');
    const launch = installExtension(first.mcpb, installed);
    assert.deepEqual(verifyDesktopChatDelivery(installed), identity);
    const refused = () => {
        assert.throws(() => verifyDesktopChatDelivery(installed));
        const result = spawnSync(launch.command, launch.args, { encoding: 'utf8', input: '', env: { NODE_ENV: 'test', MEDIFLOW_DESKTOP_CREDENTIALS: path.join(work, 'credentials') } });
        assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', UNAVAILABLE]);
    };
    const card = path.join(installed, 'server/card.mjs'), original = readFileSync(card);
    appendFileSync(card, '\n');
    refused();
    writeFileSync(card, original);
    writeFileSync(path.join(installed, 'server/extra.mjs'), '');
    refused();
    rmSync(path.join(installed, 'server/extra.mjs'));
    assert.deepEqual(verifyDesktopChatDelivery(installed), identity);
    const delivered = path.join(work, 'one/codex/plugins/mediflow-desktop/.mcp.json');
    appendFileSync(delivered, ' ');
    assert.throws(() => verifyDesktopChatDelivery(path.join(work, 'one')));
    assert.equal(existsSync(path.join(work, 'credentials')), false);
});

test('an installed package starts without keys, pairs one registration per host, drops it on update and leaves nothing after removal', { ...posix, timeout: 120000 }, async t => {
    const fixture = await desktopChatFixture(t);
    const work = workspace(t), data = realpathSync(fixture.root);
    const credentials = fixture.env.MEDIFLOW_DESKTOP_CREDENTIALS, hostCredentials = path.join(credentials, 'claude_desktop');
    const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', MEDIFLOW_DESKTOP_CREDENTIALS: credentials, HOME: path.join(work, 'home') };
    const installed = path.join(work, 'Claude Extensions', 'mediflow-desktop');
    const first = await packageDesktopChat(path.join(work, 'first'), data, { admit: () => revisions.first });
    let launch = installExtension(first.mcpb, installed);
    const open = async () => { const chat = stdioClient(t, launch.command, launch.args, env); await chat.open(); return chat; };
    const catalog = async () => {
        const chat = await open();
        const names = (await chat.send('tools/list', {})).result.tools.map((tool: { name: string }) => tool.name).sort();
        await chat.close();
        return names;
    };
    const [launcher] = launch.args;
    assert.ok(launcher);
    const run = (...args: string[]) => promisify(execFile)(launch.command, [launcher, ...args], { env }).then(result => JSON.parse(result.stdout));
    const pair = async () => {
        const pairing = await run('collega', 'claude_desktop', fixture.origin);
        return fixture.approve('anthropic', pairing.requestId, pairing.code);
    };

    assert.deepEqual(await catalog(), ['mediflow_apri']);
    assert.equal(existsSync(credentials), false);

    await pair();
    assert.deepEqual(readdirSync(hostCredentials), [first.fingerprint]);
    const chat = await open();
    assert.deepEqual((await chat.send('tools/list', {})).result.tools.map((tool: { name: string }) => tool.name).sort(), TOOLS);
    const [card] = (await chat.send('resources/read', { uri: CARD_URI })).result.contents;
    assert.equal(card.mimeType, CARD_MIME_TYPE);
    assert.equal(card.text.includes(readFileSync(path.join(installed, 'server/card.mjs'), 'utf8')), true);
    const request = JSON.parse((await chat.call('mediflow_richiedi', { operation: 'measurements' })).content[0].text).request;
    const tab = randomUUID(), lifetime = new AbortController();
    const preview = await previewDesktopRequest(request, fixture.session.projection, fixture.generation, tab, lifetime.signal,
        { patientId: fixture.patientId, patientVersion: 1, diagnoses: null, documentId: null, page: 0 }, fixture.database, fixture.select, () => true, () => 'LocalName');
    const delivery = confirmDesktopRequest(request, fixture.session.projection, tab, preview.sha256);
    assert.equal((await chat.call('mediflow_leggi', { request, delivery })).content[0].text, preview.json);
    assert.equal((await chat.call('mediflow_leggi', { request, delivery })).isError, true);
    lifetime.abort();
    await chat.close();
    const wire = chat.output.join('\n');
    for (const local of [fixture.patientId, fixture.actor, fixture.fiscalCode, 'PrivateGiven', 'PrivateFamily', 'PrivateAddress', 'PrivatePhoneCall', 'PrivateLabel', 'LocalName', data, work]) {
        assert.equal(wire.includes(local), false, 'private value on stdio');
    }
    assert.deepEqual(verifyDesktopChatDelivery(installed), { version: first.version, revision: revisions.first, fingerprint: first.fingerprint });
    assert.deepEqual(readdirSync(path.join(hostCredentials, first.fingerprint)).map(file => file.replace(/[a-f0-9]{8}-[a-f0-9-]{27}/u, 'ref')).sort(), ['link.json', 'pairing-ref.json', 'ref.json']);
    assert.equal(statSync(path.join(hostCredentials, first.fingerprint, 'link.json')).mode & 0o777, 0o600);

    const second = await packageDesktopChat(path.join(work, 'second'), data, { admit: () => revisions.second });
    rmSync(installed, { recursive: true });
    launch = installExtension(second.mcpb, installed);
    assert.deepEqual(verifyDesktopChatDelivery(installed), { version: second.version, revision: revisions.second, fingerprint: second.fingerprint });
    assert.deepEqual(await catalog(), ['mediflow_apri']);
    const renewed = await pair();
    assert.deepEqual(readdirSync(hostCredentials), [second.fingerprint]);
    assert.deepEqual(await catalog(), TOOLS);

    createAgentMandateStore(fixture.database).revoke(renewed.id, fixture.actor, fixture.generation);
    assert.deepEqual(await catalog(), ['mediflow_apri']);

    assert.deepEqual(await run('scollega', 'claude_desktop'), { status: 'unlinked' });
    assert.equal(existsSync(hostCredentials), false);
    rmSync(installed, { recursive: true });
    assert.deepEqual(readdirSync(credentials), []);
    assert.equal(existsSync(path.join(work, 'home')), false);

    const codex = path.join(second.codexMarketplace, 'plugins/mediflow-desktop');
    const server = JSON.parse(readFileSync(path.join(codex, '.mcp.json'), 'utf8')).mcpServers['mediflow-desktop'];
    const local = stdioClient(t, path.join(codex, server.command), server.args, { ...env, PATH: '/nonexistent' });
    await local.open();
    assert.deepEqual((await local.send('tools/list', {})).result.tools.map((tool: { name: string }) => tool.name), ['mediflow_apri']);
    await local.close();
    assert.deepEqual(local.output.filter(line => !line.startsWith('{')), []);
});

test('il pacchetto installa il plugin di ChatGPT solo dopo conferma e distingue i due errori', posix, async t => {
    const work = workspace(t);
    const folder = path.join(work, 'Cartella della chat');
    const data = path.join(work, 'data');
    await packageDesktopChat(folder, data, { admit: () => revisions.first });
    const command = path.join(folder, 'Installa in ChatGPT.command');
    assert.equal(statSync(command).mode & 0o777, 0o755);
    const cli = path.join(work, 'codex');
    const calls = path.join(work, 'chiamate');
    writeFileSync(cli, '#!/bin/sh\nprintf "%s\\n" "$@" >> "$LOG"\n[ "$2" != "$FAIL" ]\n', { mode: 0o755 });
    const app = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
    const original = readFileSync(command, 'utf8');
    assert.ok(original.includes(app));
    const guide = path.join(folder, 'prova.command');
    writeFileSync(guide, original.replace(app, '"$CLI"'), { mode: 0o755 });
    const invoke = (answer: string, fail = '', executable = cli) => {
        writeFileSync(calls, '');
        const result = spawnSync(guide, [], { encoding: 'utf8', cwd: work, timeout: 5000,
            env: { NODE_ENV: 'test', HOME: work, CLI: executable, LOG: calls, FAIL: fail }, input: answer + '\n' });
        assert.equal(result.stderr, '');
        return { status: result.status, message: result.stdout, args: readFileSync(calls, 'utf8').trim().split('\n') };
    };
    for (const answer of ['', 'no', 'SÌ', '1; exit 0']) {
        const cancel = invoke(answer);
        assert.equal(cancel.status, 0);
        assert.match(cancel.message, /annullata/u);
        assert.deepEqual(cancel.args, ['']);
    }
    const addFolder = ['plugin', 'marketplace', 'add', path.join(folder, 'codex')];
    const addPlugin = [...addFolder, 'plugin', 'add', 'mediflow-desktop@mediflow-desktop-local'];
    const missing = invoke('1', '', path.join(work, 'assente'));
    assert.equal(missing.status, 1);
    assert.deepEqual(missing.args, ['']);
    assert.match(missing.message, /Applicazioni/u);
    for (const step of ['marketplace', 'add']) {
        const failure = invoke('1', step);
        assert.equal(failure.status, 1);
        assert.match(failure.message, step === 'marketplace' ? /cartella del plugin/u : /Riprova/u);
        assert.deepEqual(failure.args, step === 'marketplace' ? addFolder : addPlugin);
        assert.doesNotMatch(failure.message, /Plugin installato/u);
    }
    const installed = invoke('1');
    assert.equal(installed.status, 0);
    assert.match(installed.message, /Plugin installato.*Assistenti collegati/u);
    assert.deepEqual(installed.args, addPlugin);
    rmSync(guide);
    assert.doesNotThrow(() => verifyDesktopChatDelivery(folder));
    appendFileSync(command, '\n');
    assert.throws(() => verifyDesktopChatDelivery(folder));
});

test('la preparazione dal Finder riapre solo la stessa consegna integra per archivio e versione', posix, async t => {
    const work = workspace(t);
    const data = path.join(work, 'data');
    const another = path.join(work, 'altra cartella');
    mkdirSync(another);
    const options = { finder: true, admit: () => revisions.first };
    const first = await packageDesktopChat(work, data, options);
    const folder = path.dirname(first.mcpb);
    assert.equal(path.dirname(folder), work);
    assert.match(path.basename(folder), /^Chat MediFlow [0-9a-f]{12}$/u);
    assert.equal(statSync(folder).mode & 0o777, 0o700);
    assert.equal(verifyDesktopChatDelivery(folder).fingerprint, first.fingerprint);
    assert.deepEqual(await packageDesktopChat(work, data, options), first);
    await assert.rejects(packageDesktopChat(folder, data, { admit: options.admit }));
    writeFileSync(path.join(folder, '.DS_Store'), 'finder');
    assert.deepEqual(await packageDesktopChat(work, data, options), first);
    const other = await packageDesktopChat(work, another, options);
    assert.notEqual(path.dirname(other.mcpb), folder);
    const updated = await packageDesktopChat(work, data, { ...options, admit: () => revisions.second });
    assert.notEqual(path.dirname(updated.mcpb), folder);
    assert.deepEqual(readdirSync(data), []);
    const installer = path.join(folder, 'Installa in ChatGPT.command');
    const expected = readFileSync(installer);
    appendFileSync(installer, 'modifica');
    await assert.rejects(packageDesktopChat(work, data, options));
    assert.deepEqual(readFileSync(installer), Buffer.concat([expected, Buffer.from('modifica')]));
    writeFileSync(installer, expected);
    rmSync(installer);
    await assert.rejects(packageDesktopChat(work, data, options), /incompleto/u);
    writeFileSync(installer, expected, { mode: 0o644 });
    await assert.rejects(packageDesktopChat(work, data, options), /incompleto/u);
    rmSync(installer);
    writeFileSync(installer, expected, { mode: 0o755 });
    writeFileSync(path.join(folder, 'Collega altra chat.command'), 'altro');
    await assert.rejects(packageDesktopChat(work, data, options));
    assert.deepEqual(await packageDesktopChat(work, another, options), other);
});
