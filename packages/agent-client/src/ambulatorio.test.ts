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
        const proposed = 'CF_TEST_00000011';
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
            assert.equal(response.cf_proposto_suffisso, visit.cf_proposto ? '002S' : null);
            assert.equal(response.ultime_4, visit.cf ? '002S' : null);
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
