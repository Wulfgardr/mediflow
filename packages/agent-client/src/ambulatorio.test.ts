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
