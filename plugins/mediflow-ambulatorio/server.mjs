import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveAmbulatorio } from '../../packages/agent-client/src/ambulatorio.ts';
import { agentPrivateDirectory, readPrivateRecord } from '../../packages/agent-client/src/credentials.ts';
import { verifyAmbulatorioInstallation } from './ledger.mjs';

const home = process.env.MEDIFLOW_AMBULATORIO_HOME ?? path.join(os.homedir(), '.mediflow-ambulatorio');

try {
    if (process.versions.node.split('.')[0] !== '24' || process.platform === 'win32' || !path.isAbsolute(home)) throw Error();
    const installation = fs.realpathSync(fileURLToPath(new URL('.', import.meta.url)));
    verifyAmbulatorioInstallation(installation);
    serveAmbulatorio(home, readPrivateRecord(path.join(agentPrivateDirectory(home), 'config.json'), 8192), installation);
} catch (error) {
    const code = typeof error?.code === 'string' ? ' (' + error.code + ')' : '';
    process.stderr.write('MEDIFLOW_AMBULATORIO_SETUP_REQUIRED: verifica configurazione, installazione e Node 24.' + code + '\n');
    process.exitCode = 1;
}
