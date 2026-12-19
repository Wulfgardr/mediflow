import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { desktopChannels } from '../packages/aip/src/desktop-chat-channel.ts';
import { unzipSync, zipSync } from 'fflate';
import { verifySourceRuntime } from './source-runtime.mjs';
import { launcherSystemEnvironment } from './launcher-child-env.mjs';
import { createDesktopLedger, LEDGER, PACKAGE_NAME, parseDesktopLedger, RUNTIME, sha256, verifyDesktopPackage } from '../plugins/mediflow-desktop/src/package-ledger.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const plugin = path.join(root, 'plugins', PACKAGE_NAME);
const DELIVERY_LEDGER = PACKAGE_NAME + '.ledger.json';
const ARCHIVE_TIME = new Date(2000, 0, 1);
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

export function admittedDesktopRevision(sourceRoot) {
  const { identity } = verifySourceRuntime(sourceRoot);
  const git = args => execFileSync('git', args, { cwd: sourceRoot, encoding: 'utf8', env: launcherSystemEnvironment() }).trim();
  if (git(['rev-parse', 'HEAD']) !== identity.revision || git(['status', '--porcelain', '--untracked-files=normal'])) throw new Error('Source differs from the admitted build');
  return identity.revision;
}

async function bundle(entry) {
  const result = await build({ absWorkingDir: root, entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'esm',
    target: 'node24', legalComments: 'none', charset: 'utf8', logLevel: 'silent',
    banner: { js: "import { createRequire as mediflowCreateRequire } from 'node:module';\nconst require = mediflowCreateRequire(import.meta.url);" } });
  return Buffer.from(result.outputFiles[0].contents);
}

function files(directory, prefix = '') {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.isDirectory()) return files(path.join(directory, entry.name), prefix + entry.name + '/');
    if (!entry.isFile()) throw new Error('Package contains a special file');
    return [prefix + entry.name];
  });
}

export async function packageDesktopChat(destination, dataDir, { sourceRoot = root, admit = admittedDesktopRevision, finder = false } = {}) {
  if (!path.isAbsolute(destination) || (!finder && fs.existsSync(destination)) || !path.isAbsolute(dataDir)
    || fs.realpathSync(dataDir) !== dataDir || !fs.statSync(dataDir).isDirectory()) throw new Error('Package paths unavailable');
  if (Number(process.versions.node.split('.')[0]) !== 24 || process.platform === 'win32') throw new Error('Node 24.x on a POSIX system required');
  const revision = admit(sourceRoot);
  const nodePath = fs.realpathSync(process.execPath);
  if (/["\\\x00-\x1f]/u.test(nodePath)) throw new Error('Node path cannot be represented by the POSIX launcher');
  const portable = readJson(path.join(plugin, 'plugin.json')), claude = readJson(path.join(plugin, 'claude/manifest.json'));
  const { name, version, description, author } = portable;
  const server = new Map([
    ...['launch.mjs', 'card.html', 'card.mjs'].map(file => [file, fs.readFileSync(path.join(plugin, 'src', file))]),
    ['transport.mjs', await bundle('plugins/mediflow-desktop/src/transport.mjs')],
    ['desktop-chat-child.mjs', await bundle('scripts/desktop-chat-child.mjs')],
    [RUNTIME, Buffer.from(JSON.stringify({ schemaVersion: 1, nodePath, sourceRoot: fs.realpathSync(sourceRoot), revision, dataDir }) + '\n')],
  ]);
  const ledger = Buffer.from(createDesktopLedger({ version, revision }, server));
  server.set(LEDGER, ledger);
  const payload = prefix => [...server].map(([file, bytes]) => [prefix + file, bytes]);
  claude.server.mcp_config.command = nodePath;
  const archive = new Map([['manifest.json', json(claude)], ...payload('server/')]);
  const codex = new Map([
    ['.agents/plugins/marketplace.json', json({ name: 'mediflow-desktop-local', interface: { displayName: 'MediFlow' },
      plugins: [{ name, source: { source: 'local', path: './plugins/' + name }, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }] })],
    [`plugins/${name}/.codex-plugin/plugin.json`, json({ name, version, description, author, mcpServers: './.mcp.json', interface: portable.extensions['com.openai'].interface })],
    [`plugins/${name}/.mcp.json`, json({ mcpServers: readJson(path.join(plugin, 'mcp.json')).mcpServers })],
    [`plugins/${name}/bin/${name}`, fs.readFileSync(path.join(plugin, 'bin', name))],
    ...payload(`plugins/${name}/server/`),
  ]);
  const mcpb = `${name}-${version}.mcpb`;
  const delivery = new Map([[mcpb, Buffer.from(zipSync(Object.fromEntries([...archive].sort(([left], [right]) => left < right ? -1 : 1)
    .map(([file, bytes]) => [file, [new Uint8Array(bytes), { level: 9, mtime: ARCHIVE_TIME, os: 3, attrs: 0o100644 * 65536 }]]))))],
    ...[...codex].map(([file, bytes]) => ['codex/' + file, bytes])]);
  delivery.set('Installa in ChatGPT.command', fs.readFileSync(path.join(plugin, 'bin/installa-chatgpt')));
  const fingerprint = sha256(ledger);
  if (finder) destination = path.join(fs.realpathSync(destination), 'Chat MediFlow ' + fingerprint.slice(0, 12));
  const guides = desktopChannels.map(({ label, recipient }) => {
    const file = `Collega ${label}.command`;
    delivery.set(file, Buffer.from(`#!/bin/sh
cd -P "\${0%/*}" || exit 1
exec "./codex/plugins/${name}/bin/${name}" abbina ${recipient.host}
`));
    return path.join(destination, file);
  });
  delivery.set(DELIVERY_LEDGER, json({ schemaVersion: 1, name, version, revision, fingerprint,
    files: Object.fromEntries([...delivery].sort(([left], [right]) => left < right ? -1 : 1).map(([file, bytes]) => [file, sha256(bytes)])) }));
  const result = { version, revision, fingerprint, guides, mcpb: path.join(destination, mcpb), codexMarketplace: path.join(destination, 'codex'),
    launcher: path.join(destination, 'codex/plugins', name, 'server/launch.mjs') };
  const executable = file => file.endsWith('/bin/' + name) || file.endsWith('.command');
  if (finder && fs.existsSync(destination)) {
    const stat = fs.lstatSync(destination);
    const matches = !stat.isSymbolicLink() && stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077)
      && files(destination).every(file => path.basename(file) === '.DS_Store' || delivery.has(file))
      && [...delivery].every(([file, bytes]) => {
        const target = path.join(destination, file);
        if (!fs.existsSync(target)) return false;
        const entry = fs.lstatSync(target);
        return entry.isFile() && entry.size === bytes.length && (!executable(file) || !!(entry.mode & 0o100))
          && fs.readFileSync(target).equals(bytes);
      });
    if (!matches) throw new Error('Pacchetto modificato o incompleto. Nel Finder sposta «' + path.basename(destination) + '» fuori da ~/Library/Application Support e riprova.');
    return result;
  }
  fs.mkdirSync(destination, { mode: 0o700 });
  for (const [file, bytes] of delivery) {
    const target = path.join(destination, file);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, bytes, { flag: 'wx', mode: executable(file) ? 0o755 : 0o644 });
  }
  return result;
}

export function verifyDesktopChatDelivery(location) {
  const directory = fs.realpathSync(location);
  if (!fs.existsSync(path.join(directory, DELIVERY_LEDGER))) {
    const { ledger, fingerprint } = verifyDesktopPackage(path.join(directory, 'server'));
    return { version: ledger.version, revision: ledger.revision, fingerprint };
  }
  const delivery = readJson(path.join(directory, DELIVERY_LEDGER));
  if (Object.keys(delivery).join() !== 'schemaVersion,name,version,revision,fingerprint,files' || delivery.schemaVersion !== 1 || delivery.name !== PACKAGE_NAME
    || files(directory).sort().join() !== [...Object.keys(delivery.files), DELIVERY_LEDGER].sort().join()) throw new Error('package_unavailable');
  for (const [file, digest] of Object.entries(delivery.files)) if (sha256(fs.readFileSync(path.join(directory, file))) !== digest) throw new Error('package_unavailable');
  const installed = verifyDesktopPackage(path.join(directory, 'codex/plugins', PACKAGE_NAME, 'server'));
  const archive = unzipSync(fs.readFileSync(path.join(directory, `${PACKAGE_NAME}-${delivery.version}.mcpb`)));
  const archived = parseDesktopLedger(Buffer.from(archive['server/' + LEDGER]));
  if (installed.fingerprint !== delivery.fingerprint || sha256(archive['server/' + LEDGER]) !== delivery.fingerprint
    || Object.keys(archive).sort().join() !== ['manifest.json', ...[...Object.keys(archived.files), LEDGER].map(file => 'server/' + file)].sort().join()
    || !Object.entries(archived.files).every(([file, digest]) => sha256(archive['server/' + file]) === digest)
    || installed.ledger.version !== delivery.version || installed.ledger.revision !== delivery.revision) throw new Error('package_unavailable');
  return { version: delivery.version, revision: delivery.revision, fingerprint: delivery.fingerprint };
}

if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  try {
    const [command, ...rest] = process.argv.slice(2);
    if (command === 'verifica' && rest.length === 1) process.stdout.write(JSON.stringify(verifyDesktopChatDelivery(rest[0])) + '\n');
    else if (command === 'crea' && rest.length === 2) process.stdout.write(JSON.stringify(await packageDesktopChat(rest[0], rest[1])) + '\n');
    else throw new Error('Expected crea <destination> <data directory> or verifica <package>');
  } catch { process.stderr.write('Pacchetto MediFlow non disponibile: servono una build ammessa, percorsi canonici e file integri.\n'); process.exitCode = 1; }
}
