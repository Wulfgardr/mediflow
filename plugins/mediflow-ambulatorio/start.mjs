import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAmbulatorioLedger, LEDGER, sha256, verifyAmbulatorioInstallation } from './ledger.mjs';

const home = process.env.MEDIFLOW_AMBULATORIO_HOME ?? path.join(os.homedir(), '.mediflow-ambulatorio');
const plugin = fileURLToPath(new URL('.', import.meta.url));
const repository = path.resolve(plugin, '../..');
const BUNDLED = ['server.mjs', 'verify.mjs', 'render-pdf.mjs'];
const COPIED = ['visit.py', 'fonts/DejaVuSansMono.ttf', 'fonts/DejaVu-LICENSE.txt'];

try {
    if (process.versions.node.split('.')[0] !== '24' || process.platform === 'win32' || process.argv[2] !== 'configura' || !path.isAbsolute(home)) throw Error();
    const fromRepository = relative => pathToFileURL(path.join(repository, relative)).href;
    await import(fromRepository('scripts/register-strip-types-loader.mjs'));
    const { configureAmbulatorio, writePrivateFile } = await import(fromRepository('packages/agent-client/src/ambulatorio.ts'));
    const { bundleForNode } = await import(fromRepository('scripts/node-bundle.mjs'));
    const [origin, downloads = path.join(os.homedir(), 'Downloads'), ...physicianCodes] = process.argv.slice(3);
    const files = new Map();
    for (const name of BUNDLED) files.set(name, await bundleForNode(path.join('plugins/mediflow-ambulatorio', name)));
    for (const name of COPIED) files.set(name, fs.readFileSync(path.join(plugin, name)));
    let installation;
    const kit = configureAmbulatorio(home, path.join(home, 'config.json'), { repository, origin, downloads, physicianCodes },
        root => { installation = install(root, files, identity()); });
    writePrivateFile(kit, 'launcher.mjs', 'await import(' + JSON.stringify(pathToFileURL(path.join(installation, 'server.mjs')).href) + ');\n');
    process.stdout.write('MediFlow Ambulatorio configurato. In MediFlow, Impostazioni → Agenti → Cartella del kit, indica: ' + kit + '\n');
} catch {
    process.stderr.write('MEDIFLOW_AMBULATORIO_SETUP_REQUIRED: verifica configurazione, checkout e Node 24.\n');
    process.exitCode = 1;
}

function identity() {
    const git = (...args) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' }).trim();
    const { version } = JSON.parse(fs.readFileSync(path.join(plugin, '.codex-plugin/plugin.json'), 'utf8'));
    return { version, revision: git('rev-parse', 'HEAD') + (git('status', '--porcelain') ? '+modifiche' : ''), node: fs.realpathSync(process.execPath) };
}

function install(root, files, value) {
    const ledger = createAmbulatorioLedger(value, files);
    const destination = path.join(root, 'installazioni', sha256(ledger));
    if (!fs.existsSync(destination)) {
        const staging = path.join(root, 'installazioni', randomUUID() + '.tmp');
        try {
            fs.mkdirSync(path.join(staging, 'fonts'), { mode: 0o700, recursive: true });
            for (const [name, bytes] of [...files, [LEDGER, ledger]]) fs.writeFileSync(path.join(staging, name), bytes, { flag: 'wx', mode: 0o600 });
            fs.renameSync(staging, destination);
        } finally { fs.rmSync(staging, { recursive: true, force: true }); }
    }
    verifyAmbulatorioInstallation(destination);
    return destination;
}
