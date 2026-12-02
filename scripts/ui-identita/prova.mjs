import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const reserved = new Set([3000, 3443, 11434, 11435]);

async function freePort() {
  for (;;) {
    const server = net.createServer();
    const port = await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
    await new Promise(resolve => server.close(resolve));
    if (port >= 1024 && !reserved.has(port)) return port;
  }
}

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'mf-identita-ui-')));
const httpPort = await freePort();
let tlsPort = await freePort();
while (tlsPort === httpPort) tlsPort = await freePort();
const env = {
  ...process.env,
  MF_BANCO_SCRATCH: scratch,
  MEDIFLOW_DATA_DIR: path.join(scratch, 'banco'),
  MF_BANCO_HTTP_PORT: String(httpPort),
  MF_BANCO_TLS_PORT: String(tlsPort),
  MF_BANCO_LOCAL_ONLY: '1',
  MF_BANCO_ARTIFACTS: path.join(scratch, 'prove'),
};
const banco = 'scripts/ui-identita/banco.mjs';
const options = { cwd: root, env, stdio: 'inherit' };
const controller = new AbortController();
const { signal } = controller;
const interrupt = () => controller.abort(new Error('Prova del banco interrotta'));

async function run(args) {
  signal.throwIfAborted();
  const child = spawn(process.execPath, args, options);
  const terminate = () => child.kill('SIGTERM');
  signal.addEventListener('abort', terminate, { once: true });
  try {
    const [exitCode] = await once(child, 'close');
    signal.throwIfAborted();
    return exitCode ?? 1;
  } finally {
    signal.removeEventListener('abort', terminate);
  }
}

let code = 1;
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
try {
  const started = await run([banco, 'start']);
  if (started !== 0) throw new Error(`banco non avviato; log in ${env.MEDIFLOW_DATA_DIR}`);
  const { referenceId } = JSON.parse(readFileSync(path.join(env.MEDIFLOW_DATA_DIR, 'reference.json'), 'utf8'));
  for (const route of ['/', '/?area=incarico', '/settings', `/patients/${referenceId}/modules`, `/patients/${referenceId}/entries/new`]) {
    await fetch(`http://127.0.0.1:${httpPort}${route}`, { signal }).then(response => response.arrayBuffer());
  }
  code = await run([path.join(root, 'node_modules/@playwright/test/cli.js'), 'test', '-c', 'scripts/ui-identita/playwright.config.ts', 'web-regression']);
} catch (error) {
  console.error(error.message);
} finally {
  const stopped = spawnSync(process.execPath, [banco, 'stop'], options);
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
  if (stopped.status !== 0) code = code || 1;
  console.log(`Banco e risultati: ${scratch}`);
}
process.exitCode = code;
