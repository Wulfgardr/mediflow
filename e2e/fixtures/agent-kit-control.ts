import { demoIdentifier } from '../../lib/fixtures/demo-identifiers.mjs';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AGENT_PATIENT_CONTEXT_SCHEMA } from '../../lib/agent-local-kit-context-contract';

export function defaultKitIn(home: string) {
    return path.join(home, 'Antigravity', 'mf-ambulatorio-kit');
}

export function createPrivateKit(kit: string) {
    mkdirSync(path.dirname(kit), { recursive: true, mode: 0o700 });
    mkdirSync(kit, { mode: 0o700 });
    if (process.platform === 'win32') {
        execFileSync(process.execPath, ['--input-type=module', '-e',
            "import { restrictNewPrivateDirectory } from './scripts/windows-private-directory.mjs'; restrictNewPrivateDirectory(process.argv[1]);",
            kit], { cwd: path.resolve(__dirname, '../..') });
    }
}

export function seedExpiredContext(kit: string) {
    const directory = path.join(kit, 'contesto-pazienti');
    const secret = randomBytes(32);
    const cfHash = createHmac('sha256', secret).update(demoIdentifier(7)).digest('hex');
    const file = path.join(directory, cfHash + '.json');
    writeFileSync(path.join(kit, 'riferimento-pazienti.json'), JSON.stringify({
        segreto: secret.toString('hex'), contextSchema: AGENT_PATIENT_CONTEXT_SCHEMA,
    }), { mode: 0o600 });
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(file, JSON.stringify({
        schema: AGENT_PATIENT_CONTEXT_SCHEMA, expiresAt: 1, exportedAt: 0,
        patient: { cfHash },
    }), { mode: 0o600 });
    return file;
}

function kitFingerprint(kit: string) {
    const hash = createHash('sha256');
    for (const entry of readdirSync(kit, { recursive: true, encoding: 'utf8' }).sort()) {
        const file = path.join(kit, entry);
        const stat = lstatSync(file);
        if (!stat.isDirectory() && !stat.isFile()) throw new Error('Unexpected entry in synthetic control kit');
        hash.update(JSON.stringify([entry, stat.isDirectory() ? null : readFileSync(file).toString('base64')]));
    }
    return hash.digest('hex');
}

export async function withControlKitHome(runTests: () => Promise<void>) {
    const home = mkdtempSync(path.join(tmpdir(), 'mediflow-e2e-control-'));
    const kit = defaultKitIn(home);
    const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    try {
        createPrivateKit(kit);
        mkdirSync(path.join(kit, '.agente'), { mode: 0o700 });
        writeFileSync(path.join(kit, 'deposito.json'), '{"agente":"control"}', { mode: 0o600 });
        writeFileSync(path.join(kit, '.agente', 'control.json'), '{}', { mode: 0o600 });
        seedExpiredContext(kit);
        const before = kitFingerprint(kit);
        process.env.HOME = process.env.USERPROFILE = home;
        try {
            await runTests();
        } finally {
            if (kitFingerprint(kit) !== before) throw new Error('Synthetic control kit changed during the tests');
        }
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        rmSync(home, { recursive: true, force: true });
    }
}
