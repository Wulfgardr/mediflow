import { demoIdentifier, expandDemoIdentifiers } from '../../../lib/fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readDepositoJson, removeLocalKitCredentials, validateKitCredentialsDirectory, writeLocalKitCredentials } from '../../../lib/security/agent-local-kit-files.ts';

test('the Codex marketplace ships the Ambulatorio skill and its local MCP server', () => {
    const marketplace = JSON.parse(fs.readFileSync('.agents/plugins/marketplace.json', 'utf8'));
    const plugin = marketplace.plugins.find((entry: { name: string }) => entry.name === 'mediflow-ambulatorio');
    assert.ok(plugin);
    const root = plugin.source.path;
    assert.match(fs.readFileSync(root + '/skills/ambulatorio-visita/SKILL.md', 'utf8'), /mediflow_deposita_visita/);
    const manifest = JSON.parse(fs.readFileSync(root + '/.codex-plugin/plugin.json', 'utf8'));
    const definition = JSON.parse(fs.readFileSync(root + '/' + manifest.mcpServers, 'utf8'));
    assert.equal(definition.mcpServers['mediflow-visit-agent'].command, 'node');
    assert.ok(fs.existsSync(root + '/start.mjs'));
});

test('Ambulatorio refuses physical aliases of synchronized destinations before writing', {
    skip: process.platform === 'win32',
}, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-ambulatorio-cloud-test-'));
    try {
        const cloud = path.join(home, 'synthetic-cloud');
        const downloads = path.join(home, 'synthetic-intake');
        fs.mkdirSync(cloud, { mode: 0o700 });
        fs.mkdirSync(downloads, { mode: 0o700 });
        fs.symlinkSync(cloud, path.join(home, 'Documents'));
        fs.symlinkSync(cloud, path.join(home, 'alias'));
        for (const entry of ['Documents', 'alias']) {
            const destination = path.join(home, entry, 'ambulatorio');
            const result = spawnSync(process.execPath, ['plugins/mediflow-ambulatorio/start.mjs', 'configura',
                'http://127.0.0.1:65534', downloads], { env: { ...process.env, HOME: home, MEDIFLOW_AMBULATORIO_HOME: destination } });
            assert.equal(result.status, 1, `cloud destination admitted through ${entry}`);
            assert.deepEqual(fs.readdirSync(cloud), []);
        }
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
});

test('the visit worker returns only the last four characters of a proposed tax code and no em dash', {
    skip: process.platform === 'win32',
}, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-ambulatorio-cf-test-'));
    try {
        fs.chmodSync(root, 0o700);
        const proposed = demoIdentifier(11);
        const dettato = 'Visita sintetica senza codice fiscale.';
        const today = new Date();
        const date = [today.getFullYear(), today.getMonth() + 1, today.getDate()].map(part => String(part).padStart(2, '0')).join('-');
        const cases = [
            { id: '11111111-1111-4111-8111-111111111111', cf: null, cf_origine: null, cf_proposto: proposed },
            { id: '22222222-2222-4222-8222-222222222222', cf: proposed, cf_origine: 'dettato valido', cf_proposto: null },
        ];
        for (const [index, visit] of cases.entries()) {
            const text = dettato + ' ' + index;
            const folder = path.join(root, visit.id);
            fs.mkdirSync(folder, { mode: 0o700 });
            fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify({ ...visit, date, from: 0, closed: 0, until: 0,
                pdf: visit.cf_proposto ? { ['a'.repeat(64)]: { patients: [proposed], doctors: [] } } : {},
                pdf_accettati: [], frozen: false, dossier: null, raccolta_completa: true, avvisi: [],
                dettatoSha256: createHash('sha256').update(text).digest('hex') }), { mode: 0o600 });
            const result = spawnSync('python3', ['-I', '-B', 'plugins/mediflow-ambulatorio/visit.py'], {
                input: JSON.stringify({ root, config: { physicianCodes: [] }, action: 'acquire', args: { dettato: text, visitId: visit.id } }), encoding: 'utf8',
            });
            assert.equal(result.status, 0, result.stderr);
            const response = JSON.parse(result.stdout);
            assert.equal(response.visitId, visit.id, result.stdout);
            assert.equal(response.cf_proposto_suffisso, visit.cf_proposto?.slice(-4) ?? null);
            assert.equal(response.ultime_4, visit.cf?.slice(-4) ?? null);
            assert.equal('cf_proposto' in response, false);
            assert.doesNotMatch(result.stdout, /[A-Z]{6}[0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{3}[A-Z]/iu);
            assert.doesNotMatch(result.stdout, /\u2014|\\u2014/u);
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('the configured plugin folder links from MediFlow and keeps the link and its origin when configured again', {
    skip: process.platform === 'win32',
}, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-ambulatorio-kit-test-'));
    try {
        const kit = path.join(home, 'kit');
        const downloads = path.join(home, 'intake');
        fs.mkdirSync(downloads, { mode: 0o700 });
        const configure = (origin: string) => spawnSync(process.execPath, ['plugins/mediflow-ambulatorio/start.mjs', 'configura', origin, downloads],
            { env: { ...process.env, HOME: home, MEDIFLOW_AMBULATORIO_HOME: kit }, encoding: 'utf8' });
        const first = configure('http://127.0.0.1:65530');
        assert.equal(first.status, 0, first.stderr);
        const physical = fs.realpathSync(kit);
        assert.ok(first.stdout.trimEnd().endsWith(physical));
        const manifest = path.join(kit, 'deposito.json');
        assert.equal(fs.statSync(manifest).mode & 0o777, 0o600);
        const deposito = readDepositoJson(kit);
        assert.deepEqual(deposito, { agente: null, origine: 'http://127.0.0.1:65530', credenziali: path.join(physical, 'credenziali') });
        assert.equal(validateKitCredentialsDirectory(kit, deposito), path.join(physical, 'credenziali'));

        const agentRef = randomUUID();
        const origin = 'http://127.0.0.1:65530';
        writeLocalKitCredentials(kit,
            { agentRef, origin, token: 'mfa_' + 't'.repeat(43), mandateRef: randomUUID(), expiresAt: Date.now() + 60_000 },
            { agentRef, origin, token: 'mfr_' + 'r'.repeat(43) }, 'a'.repeat(64));
        const linkedFile = fs.statSync(manifest).ino;
        const linked = () => [fs.readFileSync(manifest, 'utf8'), fs.readFileSync(path.join(kit, 'config.json'), 'utf8'), fs.readdirSync(path.join(kit, 'credenziali')).sort()];
        const again = configure('http://127.0.0.1:65530');
        assert.equal(again.status, 0, again.stderr);
        assert.equal(readDepositoJson(kit).agente, agentRef);
        assert.equal(fs.statSync(manifest).ino, linkedFile);
        const before = linked();
        const linkedDeposito = fs.readFileSync(manifest, 'utf8');
        assert.equal(configure('http://127.0.0.1:65531').status, 1);
        assert.deepEqual(linked(), before);
        fs.writeFileSync(manifest, '{');
        assert.equal(configure('http://127.0.0.1:65530').status, 1);
        assert.equal(fs.readFileSync(manifest, 'utf8'), '{');
        fs.writeFileSync(manifest, linkedDeposito);
        fs.chmodSync(manifest, 0o644);
        assert.equal(configure(origin).status, 1);
        fs.chmodSync(manifest, 0o600);
        const alias = path.join(kit, 'alias.json');
        fs.linkSync(manifest, alias);
        assert.equal(configure(origin).status, 1);
        fs.unlinkSync(manifest);
        fs.symlinkSync(alias, manifest);
        assert.equal(configure(origin).status, 1);
        fs.unlinkSync(manifest);
        fs.renameSync(alias, manifest);
        assert.deepEqual(linked(), before);

        removeLocalKitCredentials(kit, agentRef);
        assert.equal(configure('http://127.0.0.1:65531').status, 0);
        assert.deepEqual(readDepositoJson(kit), { agente: null, origine: 'http://127.0.0.1:65531', credenziali: path.join(physical, 'credenziali') });
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
});

function configureInstallation(label: string) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `mediflow-ambulatorio-${label}-`));
    const home = path.join(root, 'ambulatorio');
    const downloads = path.join(root, 'scaricati');
    fs.mkdirSync(downloads, { mode: 0o700 });
    const env = { ...process.env, HOME: root, MEDIFLOW_AMBULATORIO_HOME: home };
    const configure = () => spawnSync(process.execPath, ['plugins/mediflow-ambulatorio/start.mjs', 'configura', 'http://127.0.0.1:65534', downloads],
        { env, encoding: 'utf8' });
    const installations = () => fs.readdirSync(path.join(home, 'installazioni'));
    const installed = () => {
        const [only] = installations();
        return path.join(home, 'installazioni', only!);
    };
    return { root, home, downloads, env, configure, installations, installed };
}

function serveOnce(env: NodeJS.ProcessEnv, cwd: string) {
    const { args } = JSON.parse(fs.readFileSync('plugins/mediflow-ambulatorio/.mcp.json', 'utf8')).mcpServers['mediflow-visit-agent'];
    return spawnSync(process.execPath, args, { cwd, env, input: '', encoding: 'utf8', timeout: 20000 });
}

test('configura installs a private copy that does not point at the checkout, reuses it and refuses a modified one', {
    skip: process.platform === 'win32',
}, () => {
    const setup = configureInstallation('installazione');
    try {
        const first = setup.configure();
        assert.equal(first.status, 0, first.stderr);
        const installation = setup.installed();
        const launcher = fs.readFileSync(path.join(setup.home, 'launcher.mjs'), 'utf8');
        assert.ok(launcher.includes(installation), launcher);
        assert.ok(!launcher.includes(process.cwd()), launcher);
        const files = fs.readdirSync(installation, { recursive: true, encoding: 'utf8' }).sort();
        for (const file of files) {
            const entry = fs.lstatSync(path.join(installation, file));
            assert.equal(entry.mode & 0o777, entry.isDirectory() ? 0o700 : 0o600, file);
            if (entry.isFile()) assert.ok(!fs.readFileSync(path.join(installation, file), 'utf8').includes(process.cwd()), file);
        }
        const ledger = fs.readFileSync(path.join(installation, 'ledger.json'));
        assert.equal(path.basename(installation), createHash('sha256').update(ledger).digest('hex'));
        assert.match(JSON.parse(ledger.toString()).revision, /^[0-9a-f]{40}(?:\+modifiche)?$/u);
        assert.equal(serveOnce(setup.env, setup.root).status, 0);

        const again = setup.configure();
        assert.equal(again.status, 0, again.stderr);
        assert.deepEqual(setup.installations(), [path.basename(installation)]);
        assert.deepEqual(fs.readdirSync(installation, { recursive: true, encoding: 'utf8' }).sort(), files);
        assert.equal(fs.readFileSync(path.join(setup.home, 'launcher.mjs'), 'utf8'), launcher);

        fs.appendFileSync(path.join(installation, 'visit.py'), '\n');
        const refused = serveOnce(setup.env, setup.root);
        assert.equal(refused.status, 1);
        assert.match(refused.stderr, /MEDIFLOW_AMBULATORIO_SETUP_REQUIRED/u);
        assert.equal(setup.configure().status, 1);
        assert.deepEqual(setup.installations(), [path.basename(installation)]);
    } finally {
        fs.rmSync(setup.root, { recursive: true, force: true });
    }
});

test('a failed configura keeps the previous settings, deposit and launcher', {
    skip: process.platform === 'win32',
}, () => {
    const setup = configureInstallation('configura-fallita');
    try {
        assert.equal(setup.configure().status, 0);
        const kept = ['config.json', 'deposito.json', 'launcher.mjs'];
        const read = () => kept.map(name => {
            const file = path.join(setup.home, name);
            return [name, fs.readFileSync(file, 'utf8'), fs.statSync(file).mode & 0o777];
        });
        const before = read();
        fs.appendFileSync(path.join(setup.installed(), 'visit.py'), '\n');
        const failed = spawnSync(process.execPath, ['plugins/mediflow-ambulatorio/start.mjs', 'configura', 'http://127.0.0.1:65533', setup.downloads],
            { env: setup.env, encoding: 'utf8' });
        assert.equal(failed.status, 1);
        assert.match(failed.stderr, /MEDIFLOW_AMBULATORIO_SETUP_REQUIRED/u);
        assert.deepEqual(read(), before);
        assert.match(String(before[0]![1]), /65534/u);
        assert.deepEqual(fs.readdirSync(setup.home).filter(name => name.endsWith('.tmp')), []);
    } finally {
        fs.rmSync(setup.root, { recursive: true, force: true });
    }
});

test('a configura that cannot write the settings keeps the previous launcher and leaves no staged launcher', {
    skip: process.platform === 'win32',
}, () => {
    const setup = configureInstallation('impostazioni-bloccate');
    try {
        assert.equal(setup.configure().status, 0);
        const launcher = fs.readFileSync(path.join(setup.home, 'launcher.mjs'), 'utf8');
        const deposit = fs.readFileSync(path.join(setup.home, 'deposito.json'), 'utf8');
        fs.rmSync(path.join(setup.home, 'config.json'));
        fs.mkdirSync(path.join(setup.home, 'config.json'), { mode: 0o700 });
        const failed = setup.configure();
        assert.equal(failed.status, 1);
        assert.match(failed.stderr, /MEDIFLOW_AMBULATORIO_SETUP_REQUIRED/u);
        assert.equal(fs.readFileSync(path.join(setup.home, 'launcher.mjs'), 'utf8'), launcher);
        assert.equal(fs.readFileSync(path.join(setup.home, 'deposito.json'), 'utf8'), deposit);
        assert.deepEqual(fs.readdirSync(setup.home).filter(name => name.endsWith('.tmp')), []);
    } finally {
        fs.rmSync(setup.root, { recursive: true, force: true });
    }
});

test('the installed server refuses to start when the ledger or the installed files change', {
    skip: process.platform === 'win32',
}, () => {
    const setup = configureInstallation('ledger');
    try {
        assert.equal(setup.configure().status, 0);
        const installation = setup.installed();
        const ledgerFile = path.join(installation, 'ledger.json');
        const original = fs.readFileSync(ledgerFile);
        assert.equal(serveOnce(setup.env, setup.root).status, 0);
        const mutations: [string, () => void, () => void][] = [
            ['ledger revision', () => {
                const ledger = JSON.parse(original.toString());
                fs.writeFileSync(ledgerFile, JSON.stringify({ ...ledger, revision: '0'.repeat(40) }) + '\n');
            }, () => fs.writeFileSync(ledgerFile, original)],
            ['ledger digest', () => {
                const ledger = JSON.parse(original.toString());
                fs.writeFileSync(ledgerFile, JSON.stringify({ ...ledger, files: { ...ledger.files, 'visit.py': '0'.repeat(64) } }) + '\n');
            }, () => fs.writeFileSync(ledgerFile, original)],
            ['ledger node', () => {
                const ledger = JSON.parse(original.toString());
                fs.writeFileSync(ledgerFile, JSON.stringify({ ...ledger, node: '/usr/bin/false' }) + '\n');
            }, () => fs.writeFileSync(ledgerFile, original)],
            ['extra file', () => fs.writeFileSync(path.join(installation, 'extra.mjs'), '', { mode: 0o600 }),
                () => fs.rmSync(path.join(installation, 'extra.mjs'))],
            ['missing font', () => fs.renameSync(path.join(installation, 'fonts/DejaVu-LICENSE.txt'), path.join(setup.root, 'license')),
                () => fs.renameSync(path.join(setup.root, 'license'), path.join(installation, 'fonts/DejaVu-LICENSE.txt'))],
            ['verifier mode', () => fs.chmodSync(path.join(installation, 'verify.mjs'), 0o644),
                () => fs.chmodSync(path.join(installation, 'verify.mjs'), 0o600)],
        ];
        for (const [label, mutate, restore] of mutations) {
            mutate();
            const refused = serveOnce(setup.env, setup.root);
            assert.equal(refused.status, 1, label);
            assert.match(refused.stderr, /MEDIFLOW_AMBULATORIO_SETUP_REQUIRED/u, label);
            restore();
            assert.equal(serveOnce(setup.env, setup.root).status, 0, label);
        }
    } finally {
        fs.rmSync(setup.root, { recursive: true, force: true });
    }
});

test('an installed copy whose ledger names another Node is refused even when its folder matches the ledger', {
    skip: process.platform === 'win32',
}, async () => {
    const { createAmbulatorioLedger, sha256, verifyAmbulatorioInstallation } = await import('../../../plugins/mediflow-ambulatorio/ledger.mjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-ambulatorio-node-'));
    try {
        const files = new Map([['server.mjs', Buffer.from('export {};\n')]]);
        const install = (node: string) => {
            const ledger = createAmbulatorioLedger({ version: '1.0.0', revision: 'c'.repeat(40), node }, files);
            const directory = path.join(root, sha256(ledger));
            fs.mkdirSync(directory, { mode: 0o700 });
            fs.writeFileSync(path.join(directory, 'ledger.json'), ledger, { mode: 0o600 });
            fs.writeFileSync(path.join(directory, 'server.mjs'), files.get('server.mjs')!, { mode: 0o600 });
            return directory;
        };
        assert.equal(verifyAmbulatorioInstallation(install(fs.realpathSync(process.execPath))).revision, 'c'.repeat(40));
        assert.throws(() => verifyAmbulatorioInstallation(install(path.join(root, 'altro-node'))));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

function syntheticVisit(root: string, id: string, overrides: Record<string, unknown>) {
    const folder = path.join(root, id);
    const dettato = 'Dettato sintetico ' + id;
    const pdf = createHash('sha256').update('pdf ' + id).digest('hex');
    const dossier = createHash('sha256').update('dossier ' + id).digest('hex');
    fs.mkdirSync(path.join(folder, 'dossier-' + dossier), { recursive: true, mode: 0o700 });
    fs.chmodSync(folder, 0o700);
    const write = (file: string, content: string) => fs.writeFileSync(path.join(folder, file), content, { mode: 0o600 });
    write('trascrizione.txt', dettato);
    write(pdf + '.pdf', '%PDF-sintetico');
    for (const file of [pdf + '.pdf', 'nota-visita.pdf', 'trascrizione.txt', 'estrazione-preparata.json', 'verifica.json']) {
        write(path.join('dossier-' + dossier, file), 'sintetico');
    }
    const today = new Date();
    const date = [today.getFullYear(), today.getMonth() + 1, today.getDate()].map(part => String(part).padStart(2, '0')).join('-');
    const manifest = {
        id, date, from: 0, closed: 0, until: 0, cf: demoIdentifier(11), cf_origine: 'dettato valido', cf_proposto: null,
        pdf: { [pdf]: { patients: [demoIdentifier(11)], doctors: [] } }, pdf_accettati: [pdf], pdf_letti: [pdf],
        frozen: true, dossier, raccolta_completa: true, avvisi: [], correzioni: [{ ora: 'sintetica', testo: 'correzione sintetica' }],
        dettatoSha256: createHash('sha256').update(dettato).digest('hex'), ...overrides,
    };
    write('manifest.json', JSON.stringify(manifest));
    return { folder, dettato, pdf, dossier, manifest: () => JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8')) };
}

function visitWorker(root: string, action: string, args: Record<string, unknown>, config: Record<string, unknown> = {}) {
    const result = spawnSync('python3', ['-I', '-B', 'plugins/mediflow-ambulatorio/visit.py'], {
        input: JSON.stringify({ root, config, action, args }), encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
}

test('the visit worker clears plain copies only 24 hours after a confirmed closed receipt for that visit', {
    skip: process.platform === 'win32',
}, () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-ambulatorio-scadenza-test-'));
    try {
        const root = path.join(base, 'visite');
        const downloads = path.join(base, 'scaricati');
        fs.mkdirSync(root, { mode: 0o700 });
        fs.mkdirSync(downloads, { mode: 0o700 });
        fs.writeFileSync(path.join(downloads, 'esterno.pdf'), '%PDF-esterno', { mode: 0o600 });
        const outside = path.join(base, 'fuori.pdf');
        fs.writeFileSync(outside, '%PDF-fuori', { mode: 0o600 });
        fs.mkdirSync(path.join(root, 'cartella-inattesa'), { mode: 0o700 });
        fs.writeFileSync(path.join(root, 'cartella-inattesa', 'trascrizione.txt'), 'estraneo', { mode: 0o600 });

        const deposited = syntheticVisit(root, '11111111-1111-4111-8111-111111111111', {});
        const attempted = syntheticVisit(root, '22222222-2222-4222-8222-222222222222', {});
        const running = syntheticVisit(root, '33333333-3333-4333-8333-333333333333', { frozen: false, dossier: null });
        const historical = syntheticVisit(root, '44444444-4444-4444-8444-444444444444', { frozen: true });
        const foreign = syntheticVisit(root, '55555555-5555-4555-8555-555555555555',
            { ricevuta: { visitId: '11111111-1111-4111-8111-111111111111', revisione: 3, chiusa: 0, scadenza: 0 } });
        const config = { downloads };
        const invalidReceipt = (visitId: string) => ({ visitId, copieLocali: { stato: 'senza_scadenza', motivo: 'RICEVUTA_NON_VALIDA' } });

        assert.deepEqual(visitWorker(root, 'receipt', { visitId: attempted.manifest().id, revisione: 2, stato: 'open' }, config), invalidReceipt(attempted.manifest().id));
        assert.deepEqual(visitWorker(root, 'receipt', { visitId: running.manifest().id, revisione: 2, stato: 'closed' }, config), invalidReceipt(running.manifest().id));
        for (const revisione of [0, -1, true, false, 1.5, '4', null])
            assert.deepEqual(visitWorker(root, 'receipt', { visitId: attempted.manifest().id, revisione, stato: 'closed' }, config), invalidReceipt(attempted.manifest().id));
        assert.equal(attempted.manifest().ricevuta, undefined);
        assert.equal(running.manifest().ricevuta, undefined);
        const renamed = syntheticVisit(root, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', { id: '77777777-7777-4777-8777-777777777777' });
        assert.deepEqual(visitWorker(root, 'receipt', { visitId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', revisione: 4, stato: 'closed' }, config),
            invalidReceipt('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'));
        assert.equal(renamed.manifest().ricevuta, undefined);

        const before = Date.now() / 1000;
        assert.equal(visitWorker(root, 'receipt', { visitId: deposited.manifest().id, revisione: 4, stato: 'closed' }, config).stato, 'ricevuta_registrata');
        const receipt = deposited.manifest().ricevuta;
        assert.equal(receipt.visitId, deposited.manifest().id);
        assert.ok(receipt.chiusa >= before - 1 && receipt.scadenza - receipt.chiusa === 24 * 3600);
        visitWorker(root, 'receipt', { visitId: deposited.manifest().id, revisione: 5, stato: 'closed' }, config);
        assert.deepEqual(deposited.manifest().ricevuta, receipt);

        const kept = (visit: ReturnType<typeof syntheticVisit>) => {
            assert.ok(fs.existsSync(path.join(visit.folder, 'trascrizione.txt')));
            assert.ok(fs.existsSync(path.join(visit.folder, visit.pdf + '.pdf')));
            assert.ok(fs.existsSync(path.join(visit.folder, 'dossier-' + visit.dossier, 'nota-visita.pdf')));
        };
        const rewrite = (visit: ReturnType<typeof syntheticVisit>, value: Record<string, unknown>) =>
            fs.writeFileSync(path.join(visit.folder, 'manifest.json'), JSON.stringify(value), { mode: 0o600 });

        const elapsed = (seconds: number) => ({ ...receipt, chiusa: receipt.chiusa - seconds, scadenza: receipt.scadenza - seconds });
        rewrite(deposited, { ...deposited.manifest(), ricevuta: elapsed(24 * 3600 - 60) });
        visitWorker(root, 'receipt', { visitId: deposited.manifest().id, revisione: 4, stato: 'closed' }, config);
        kept(deposited);

        fs.writeFileSync(path.join(deposited.folder, 'dossier-' + deposited.dossier, 'imprevisto.txt'), 'nome inatteso', { mode: 0o600 });
        fs.symlinkSync(outside, path.join(deposited.folder, 'a'.repeat(64) + '.pdf'));
        const aged = elapsed(24 * 3600 + 60);
        rewrite(deposited, { ...deposited.manifest(), ricevuta: aged });
        assert.deepEqual(visitWorker(root, 'deposit', { visitId: deposited.manifest().id }, config), { error: 'COPIE_LOCALI_RIMOSSE' });

        assert.ok(!fs.existsSync(path.join(deposited.folder, 'trascrizione.txt')));
        assert.ok(!fs.existsSync(path.join(deposited.folder, deposited.pdf + '.pdf')));
        assert.deepEqual(fs.readdirSync(path.join(deposited.folder, 'dossier-' + deposited.dossier)), ['imprevisto.txt']);
        assert.ok(fs.lstatSync(path.join(deposited.folder, 'a'.repeat(64) + '.pdf')).isSymbolicLink());
        assert.equal(fs.readFileSync(outside, 'utf8'), '%PDF-fuori');
        const residual = deposited.manifest();
        for (const field of ['cf', 'pdf', 'correzioni', 'avvisi', 'dossier', 'cf_origine']) assert.equal(field in residual, false, field);
        assert.deepEqual(residual.pdf_accettati, [deposited.pdf]);
        assert.deepEqual(residual.ricevuta, aged);
        assert.equal(residual.frozen, true);
        const persisted = fs.readFileSync(path.join(deposited.folder, 'manifest.json'), 'utf8');
        assert.doesNotMatch(persisted, /CF_TEST_00000011|correzione sintetica/u);
        assert.doesNotMatch(persisted, new RegExp(demoIdentifier(11), 'u'));

        for (const visit of [attempted, running, historical, foreign, renamed]) kept(visit);
        assert.equal(fs.readFileSync(path.join(downloads, 'esterno.pdf'), 'utf8'), '%PDF-esterno');
        assert.ok(fs.existsSync(path.join(root, 'cartella-inattesa', 'trascrizione.txt')));

        assert.deepEqual(visitWorker(root, 'acquire', { dettato: deposited.dettato, visitId: '66666666-6666-4666-8666-666666666666' }, config),
            { visitId: deposited.manifest().id, stato: 'depositata, copie locali rimosse' });
        assert.equal(fs.existsSync(path.join(root, '66666666-6666-4666-8666-666666666666')), false);
        assert.deepEqual(visitWorker(root, 'correct', { visitId: deposited.manifest().id, correzione: 'tardiva' }, config), { error: 'DEPOSITO_GIA_AVVIATO' });
        assert.equal(visitWorker(root, 'receipt', { visitId: deposited.manifest().id, revisione: 4, stato: 'closed' }, config).stato, 'copie_rimosse');
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

function confirmedDaysAgo(visitId: string, days: number) {
    const chiusa = Date.now() / 1000 - days * 24 * 3600;
    return { visitId, revisione: 4, chiusa, scadenza: chiusa + 24 * 3600 };
}

test('copies stay until a coherent closed receipt for the same visit is 24 hours old', {
    skip: process.platform === 'win32',
}, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-ambulatorio-ricevuta-test-'));
    try {
        fs.chmodSync(root, 0o700);
        const now = Date.now() / 1000;
        const ids = (index: number) => `a${index}aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
        const cases: Record<string, unknown>[] = [
            { ricevuta: { visitId: ids(0), scadenza: now - 1 } },
            { ricevuta: { visitId: ids(1), revisione: 5, chiusa: now - 24 * 3600 - 1 } },
            { ricevuta: { visitId: ids(2), revisione: 4, chiusa: now - 1, scadenza: now - 1 } },
            { ricevuta: { visitId: ids(3), chiusa: now - 24 * 3600 - 1, scadenza: now - 1 } },
            { copie_rimosse: now - 10 },
            { copie_rimosse: now - 10, frozen: false },
            { ricevuta: { visitId: ids(6), revisione: 4, chiusa: now - 1, scadenza: false } },
            { ricevuta: { ...confirmedDaysAgo(ids(7), 2), revisione: 0 } },
            { ricevuta: { ...confirmedDaysAgo(ids(8), 2), revisione: true } },
        ];
        const visits = cases.map((overrides, index) => syntheticVisit(root, ids(index), overrides));
        const closed = syntheticVisit(root, '99999999-9999-4999-8999-999999999999', { ricevuta: confirmedDaysAgo('99999999-9999-4999-8999-999999999999', 2) });

        visitWorker(root, 'receipt', { visitId: closed.manifest().id, revisione: 4, stato: 'closed' });
        visitWorker(root, 'receipt', { visitId: closed.manifest().id, revisione: 4, stato: 'closed' });

        visits.forEach((visit, index) => {
            assert.ok(fs.existsSync(path.join(visit.folder, 'trascrizione.txt')), String(index));
            assert.ok(fs.existsSync(path.join(visit.folder, visit.pdf + '.pdf')), String(index));
            assert.equal(visit.manifest().cf, demoIdentifier(11), String(index));
        });
        assert.deepEqual(fs.readdirSync(closed.folder).filter(name => name !== 'manifest.json' && !name.startsWith('dossier-')), []);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('an interrupted clean-up resumes from the reduced manifest without touching other visits of the same day', {
    skip: process.platform === 'win32',
}, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-ambulatorio-interruzione-test-'));
    try {
        fs.chmodSync(root, 0o700);
        const interrupted = syntheticVisit(root, '77777777-7777-4777-8777-777777777777', {});
        const reduced = { ...interrupted.manifest() };
        for (const field of ['cf', 'cf_origine', 'cf_proposto', 'pdf', 'pdf_letti', 'dossier', 'avvisi', 'correzioni']) delete reduced[field];
        fs.writeFileSync(path.join(interrupted.folder, 'manifest.json'), JSON.stringify({ ...reduced, copie_rimosse: 1, ricevuta: confirmedDaysAgo(reduced.id, 2) }), { mode: 0o600 });
        fs.writeFileSync(path.join(interrupted.folder, '.scrittura-abc123'), expandDemoIdentifiers('{"cf":"CF_TEST_00000011"}'), { mode: 0o600 });
        const sameDay = syntheticVisit(root, '88888888-8888-4888-8888-888888888888', { frozen: false, dossier: null, pdf_accettati: [] });

        visitWorker(root, 'receipt', { visitId: sameDay.manifest().id, revisione: 1, stato: 'closed' });
        assert.deepEqual(fs.readdirSync(interrupted.folder).sort(), ['manifest.json']);
        assert.deepEqual(interrupted.manifest().pdf_accettati, [interrupted.pdf]);
        assert.equal(interrupted.manifest().date, sameDay.manifest().date);
        assert.ok(fs.existsSync(path.join(sameDay.folder, 'trascrizione.txt')));
        assert.ok(fs.existsSync(path.join(sameDay.folder, sameDay.pdf + '.pdf')));
        assert.equal(sameDay.manifest().ricevuta, undefined);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
