import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Reviewed source identity, independent of the checkout used to run this gate.
// Changes to this closure require review and a deliberate update of these pins.
export const SCHEDULED_BACKUP_RUNTIME_ROSTER = Object.freeze([
  ['scripts/windows-private-directory.mjs', 'ed5115a1c3448ee3c47e2918f16a4ab4ad09443e8702a84d1bcbc0d3abbaef2c'],
  ['scripts/windows-launcher-bootstrap/index.mjs', '7c31876f125dbe110c62e68b08b80ae9839b60a761c1702b13f21ba39ca3f0f3'],
  ['scripts/windows-launcher-bootstrap/system-directory.c', '6a891f4ca0398902695c1e56af4a279bfcf923af6b57024f977b95083f3390bc', true],
  ['scripts/windows-launcher-bootstrap/build.ps1', '4b63b0d9168c677c806bef37ea1b6842fd8a2e5e5265ea1e66830b8be9deeccc', true],
  ['scripts/prepare-windows-launcher-bootstrap.mjs', 'aa77ba7c1815c059f69496c3a08a78586f11f6d8eb5d3ee0b9242af9295c55e0', true],
  ['scripts/windows-launcher-bootstrap/prebuilds/win32-x64/manifest.json', 'cc1803f2f20a06afa8417fa3c1c592757893a49e7415c51c6b61a6e390efe525', true],
  ['scripts/windows-launcher-bootstrap/prebuilds/win32-x64/system-directory.node', 'bdacc6372dc221e94bfd1d9a13e650d53398d48575ead751a1ee0c762f55384f', true],
  ['scripts/windows-launcher-bootstrap/prebuilds/win32-arm64/manifest.json', '7c1b35d5e673c01bb6f5080fc4c4ff542d74e0764149d4552095214553087b65', true],
  ['scripts/windows-launcher-bootstrap/prebuilds/win32-arm64/system-directory.node', '91b32b74693e2f6908823b3e21dfd6b446e22fecaccc90516ff5f1c84e044213', true],

  ['scripts/run-scheduled-backup.mjs', 'a347107c55555d96f29419b0a81b50d42e7f04f2e500f2ec268b9d88403a9421'],
  ['scripts/backup-destination-policy.mjs', 'e8092ad74fe3ce830ada88210348d159c1263ddc20591872a2e0087775536257'],
  ['scripts/scheduled-backup-date-fields.mjs', '308dfda5fa9acd40faaffba81f6e09cc4d95e3a064c32b43abcf905ee32fcdf9'],
  ['lib/sqlite-maintenance-admission.mjs', '8b1281ad54f76ab7ce6588611fdd4beb7e1058b1f241bbbf0d1ce76227ca30e5'],
  ['lib/sqlite-durability.mjs', '75dc15f8a383bf040d6a0b494a2889d136be248772f5ddca7cd29651d5a4a103'],
  ['lib/therapy-status-command-backup.ts', 'da7641d2b30548b09105dcbc0e202d25d9215a3e4768dff441b81c11bb6b5384'],
  ['lib/therapy-status-command-contract.ts', '3432124d9b5f8b3113265d9779fa12e1411e508b0964cfd2e1bc532f49f4a7fe'],
  ['lib/ambulatory-destructive-command-backup.ts', 'b49ba9e3e108d77e1aefc882df410e40e784b9af907edb3c2b6d9a1c85de1b12'],
  ['lib/ambulatory-destructive-command-contract.ts', 'cfe41527fa09e7a0a16afebbbd48fe303c0a2fee229cf7d00bf637e83cd08315'],
  ['lib/agent-cassette-contract.ts', '3ac82732cb2bd73ee0ee3eb5b99dc6f65ec2af2c2745869ac8f930b63bc27f28'],
  ['lib/agent-cassette-crypto.ts', '582ba814fc405541a2e4f42657f1e2f025babdd8d21af727dbaffdf44900a172'],
  ['lib/backup-artifact.ts', 'e8e2d04c68872227e400d9eafe2dd9696160c597c8e19d82d1340011418cf5f6'],
  ['lib/backup-row-layout.ts', '5e423046fa0b666b50e1ad398a228ce2a5a79269d62cabcb761236bca483a9dc'],
  ['lib/entry-revision-backup.ts', 'e21fd3dc8f8d2c847695129fc25f617dab2218da567dd754ad9f163eed189edd'],
  ['lib/diary-revision-envelope.ts', 'f96863d4e8a89339395878f8e43789d6ded6702688824801ee32ffdc12897ef4'],
  ['lib/security/attachment-file-envelope.ts', 'e22e9c91c1434ece8030d95a38db2cb9262a6b78c6fdf7865f6c796f233b6cde'],
  ['lib/attachment-payload.ts', '2db6f0b35ef7fb41a527a7d83c91c10399e0351ad2057e43d99b52c3472bf9c8'],
  ['lib/backup-audit.ts', '439e8f380c60e1834f261db73492e85dcc3010f7fe7daee35501705d1c06a6db'],
  ['lib/exemption-import-receipt.ts', '894cc749fa4f512f65d10e3ff66f0a445b129cd23c56627bfe0c549a932c1e3a'],
  ['lib/exemption-import-contract.ts', '12b97b4a54bca6a3d56103f442035b81d5269ec276789ee2febc0560e533b0e0'],
  ['lib/reference-data/prosthetics-catalog-backup.ts', 'a29b1ba111439831b12b09b4a04ad566e1c181df659534258171b5409d217af6'],
  ['lib/reference-data/prosthetics-import-options.ts', '86643b2b1b683755135c678e9a457e95537b5394ffd1d1b56f0e0f182d4075b9'],
  ['lib/is-record.ts', '5b5d1ab8a06005e886222fac280baee1f5b2c831532bce34ffbc03be9e264f3a'],
  ['lib/reference-data/prosthetics-snapshot.ts', 'a32dbdc57e1991eccd9a28324718fb280cde9364e015e7694e7d1522bb638b94'],
  ['lib/attachment-path.ts', '845962ee6c8ea23479ee58090d48ddc77d20bd5364ca3d5fd2d5c5de0c8183bd'],
  ['lib/reference-data/prosthetics-catalog-contract.ts', '7273b57dab13704a918cd75884e574fac7755f1c757ab0ddd91cc1ec7f27d41c'],
].map(([file, sha256, passive]) => Object.freeze({ path: file, sha256, passive: passive === true })));

// Import closure from lock-pinned better-sqlite3 12.6.2, bindings 1.5.0 and
// file-uri-to-path 1.0.0. JS/JSON bytes were independently compared with the
// integrity-verified installation. Never derive these pins from the payload:
// dependency code could otherwise forge the child's success receipt and exit.
// This is not an SBOM. prebuild-install is installation tooling; the native
// file has a presence check only and retains its separate ABI gate.
const DEPENDENCY_ROSTER = Object.freeze([
  ['better-sqlite3/package.json', '2477bed8910fa9e3a842f20721f86927ef6d1424851f423539c644e48ec20e84'],
  ['better-sqlite3/build/Release/better_sqlite3.node', null],
  ['better-sqlite3/lib/index.js', '82db11c4ee43a41d859988c5db42c3771dff565371f94bacbd1e4d8d6ceb47cd'],
  ['better-sqlite3/lib/database.js', '02ea23bdd23d7ac5de0675a2f32fc686e76d5c6a32bd3e3891f360e72e07f61f'],
  ['better-sqlite3/lib/sqlite-error.js', '2582d61c27680dead168543f392eb102be621dfbef282a4ca4c7c21aa5e7c75d'],
  ['better-sqlite3/lib/util.js', '92b2e39e2151b43a2252e10b6d6de876ecaf0008336a4fa1dfe1317b20f1916f'],
  ['better-sqlite3/lib/methods/aggregate.js', 'e9f74eb919ec93fe089c95ddf25a98f1f631c80418fa34fb2346ca1bc29f1b82'],
  ['better-sqlite3/lib/methods/backup.js', 'ea29d34992bb02e006d0fdeda9675ac5d2bb227aaf57468decd997e9fc9c7dbf'],
  ['better-sqlite3/lib/methods/function.js', 'f431d49303b8bbdc044b1f1b455bdad21fc9b74b007de0acb22f08f25b4febd3'],
  ['better-sqlite3/lib/methods/inspect.js', '4975a78daee850adee62ba98719d0f223819a0ec135a07c0e302994bd8dbff61'],
  ['better-sqlite3/lib/methods/pragma.js', '8b1c54475bd4340b15e25c50d53d06308be65f8f919ecbe4aa9d285ca859ad5a'],
  ['better-sqlite3/lib/methods/serialize.js', '7a10ee5c2735384b7f0c361811bc6d017db29f62b203fd3c68a35f667e2c2605'],
  ['better-sqlite3/lib/methods/table.js', '97c42d9ded1aa96c7d916b5b92f96b4e59581d50eaf629cd2c7afb78ff26a9ea'],
  ['better-sqlite3/lib/methods/transaction.js', 'bc8624a3ef689d8f78e5669020ad121e17acbc93b1d5ee5afe26860b1084c66c'],
  ['better-sqlite3/lib/methods/wrappers.js', 'a150a6271d23f4e5f8953b129f370ff096c7cdc4b812afbf080a6cf4ab741bcf'],
  ['bindings/package.json', 'a87721fe406e1f1798fef44d697b46ea1efe346fda118010334713346ee4207c'],
  ['bindings/bindings.js', '8e32a0d37f20bd6f7d5bdbf99d041aa27be47cbbe5172ac13ebf7380a10b3bf6'],
  ['file-uri-to-path/package.json', '71eb1e24bb9694f89c613fa0aa307f977dd43f41d11794c7b48fabf6c55f66b0'],
  ['file-uri-to-path/index.js', 'e62293e871bdd5a7449ff3c7956c9536ec1d2ea7369461de77322b5256bb93e7'],
].map(([file, sha256]) => Object.freeze({ path: `node_modules/${file}`, sha256 })));
const DEPENDENCY_FILES = Object.freeze(DEPENDENCY_ROSTER.map(item => item.path));

export const SCHEDULED_BACKUP_TRACING_INCLUDES = Object.freeze([
  ...SCHEDULED_BACKUP_RUNTIME_ROSTER.map(item => `./${item.path}`),
  ...DEPENDENCY_FILES.map(file => `./${file}`),
]);

const PREFIX = 'scheduled backup runtime: ';
function fail(message) { throw new Error(PREFIX + message); }

function physicalFile(root, relative) {
  let current = root;
  const parts = relative.split('/');
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) fail(`symlink is not a payload file: ${relative}`);
    if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) {
      fail(`expected physical file: ${relative}`);
    }
  }
  const resolved = fs.realpathSync(current);
  if (resolved !== current) fail(`file escapes physical payload: ${relative}`);
  return current;
}

// Serialized into a fresh Node process. No application main, DB open, native
// addon, write, child process, inherited loader or global search path is allowed.
async function importProbe(root, files) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const { createRequire, isBuiltin, registerHooks } = await import('node:module');
  if (process.argv.length !== 1 || !process.permission
      || process.permission.has('fs.write') || process.permission.has('addons')) {
    throw new Error('probe must have no main argument, write permission or native addon permission');
  }
  const allowed = new Set(files.map(file => path.join(root, file)));
  const resolvedFiles = new Set();
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'node:sqlite' || specifier === 'sqlite') throw new Error('DB access forbidden');
      const result = nextResolve(specifier, context);
      if (isBuiltin(result.url)) return result;
      const url = new URL(result.url);
      if (url.protocol !== 'file:' || url.search || url.hash) throw new Error('non-payload resolution');
      const filename = fileURLToPath(url);
      if (!allowed.has(filename) || fs.realpathSync(filename) !== filename) {
        throw new Error(`resolution outside approved payload closure: ${filename}`);
      }
      resolvedFiles.add(path.relative(root, filename).split(path.sep).join('/'));
      return result;
    },
  });
  const runner = pathToFileURL(path.join(root, 'scripts/run-scheduled-backup.mjs'));
  await import(runner.href);
  // better-sqlite3 loads bindings lazily on construction: import both real CJS
  // packages explicitly, without constructing a database or loading its addon.
  const require = createRequire(runner);
  for (const [name, entry] of [
    ['better-sqlite3', 'better-sqlite3/lib/index.js'],
    ['bindings', 'bindings/bindings.js'],
    ['file-uri-to-path', 'file-uri-to-path/index.js'],
  ]) {
    if (require.resolve(name) !== path.join(root, 'node_modules', entry)) {
      throw new Error(`unexpected package entry: ${name}`);
    }
    if (typeof require(name) !== 'function') throw new Error(`unexpected package export: ${name}`);
  }
  if (fs.existsSync(process.env.MEDIFLOW_DATA_DIR)) throw new Error('probe created a data directory');
  console.log(JSON.stringify({ imported: true, databaseAccess: 'denied', resolvedFiles: [...resolvedFiles].sort() }));
}

function probeChild(root, probeRoot, timeoutMs) {
  const files = [...SCHEDULED_BACKUP_RUNTIME_ROSTER.map(item => item.path), ...DEPENDENCY_FILES];
  const code = `(${importProbe.toString()})(${JSON.stringify(root)},${JSON.stringify(files)}).catch(error => { console.error(error); process.exitCode = 1; });`;
  return new Promise((resolve, reject) => {
    let output = '';
    let failure;
    let killTimer;
    const child = spawn(process.execPath, [
      '--permission', `--allow-fs-read=${root}`, `--allow-fs-read=${probeRoot}`,
      '--no-global-search-paths', '--input-type=module', '-e', code,
    ], {
      cwd: root,
      env: {
        MEDIFLOW_DATA_DIR: path.join(probeRoot, 'forbidden-data'),
        MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1', NEXT_TELEMETRY_DISABLED: '1',
        ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stop = message => {
      if (failure) return;
      failure = new Error(PREFIX + message);
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 250);
    };
    const timer = setTimeout(() => stop(`import exceeded ${timeoutMs}ms`), timeoutMs);
    const receive = bytes => {
      output += bytes.toString();
      if (output.length > 64 * 1024) { output = output.slice(0, 64 * 1024); stop('import output exceeded limit'); }
    };
    child.stdout.on('data', receive);
    // Keep diagnostics separate so a successful import cannot conceal a failed
    // JSON receipt among warnings from Node's TypeScript module detection.
    let diagnostics = '';
    child.stderr.on('data', bytes => {
      diagnostics += bytes.toString();
      if (diagnostics.length > 64 * 1024) { diagnostics = diagnostics.slice(0, 64 * 1024); stop('import diagnostics exceeded limit'); }
    });
    child.once('error', error => { failure = new Error(PREFIX + error.message); });
    child.once('close', (status, signal) => {
      clearTimeout(timer); clearTimeout(killTimer);
      if (failure) { reject(failure); return; }
      if (status !== 0) { reject(new Error(PREFIX + `import failed (${status ?? signal}): ${diagnostics.trim()}`)); return; }
      try { resolve(JSON.parse(output.trim())); }
      catch { reject(new Error(PREFIX + 'import did not return its receipt')); }
    });
  });
}

/** Verify the physical payload supplied by the caller, without running a job.
 * Does not qualify a distributed artifact unless called on that exact artifact;
 * does not qualify native ABI, signing, audit recovery or online repair drain.
 */
export async function assertScheduledBackupRuntime(runtimeRoot, { timeoutMs = 10_000 } = {}) {
  let probeRoot;
  try {
    if (process.versions.node.split('.')[0] !== '24') fail('Node 24 is required');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) fail('timeout must be 1–60000ms');
    if (typeof runtimeRoot !== 'string' || !path.isAbsolute(runtimeRoot)) fail('runtime root must be absolute');
    const rootStat = fs.lstatSync(runtimeRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) fail('runtime root must be a physical directory');
    const root = fs.realpathSync(runtimeRoot);
    for (const item of SCHEDULED_BACKUP_RUNTIME_ROSTER) {
      const file = physicalFile(root, item.path);
      if (createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== item.sha256) {
        fail(`source hash mismatch: ${item.path}`);
      }
    }
    for (const item of DEPENDENCY_ROSTER) {
      const file = physicalFile(root, item.path);
      if (item.sha256 !== null && createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== item.sha256) {
        fail(`dependency hash mismatch: ${item.path}`);
      }
    }
    for (const [name, version] of [['better-sqlite3', '12.6.2'], ['bindings', '1.5.0'], ['file-uri-to-path', '1.0.0']]) {
      const manifest = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', name, 'package.json'), 'utf8'));
      if (manifest.name !== name || manifest.version !== version) fail(`unexpected package identity: ${name}`);
    }
    probeRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-scheduler-import-')));
    const receipt = await probeChild(root, probeRoot, timeoutMs);
    if (receipt.imported !== true || receipt.databaseAccess !== 'denied'
        || !Array.isArray(receipt.resolvedFiles)
        || SCHEDULED_BACKUP_RUNTIME_ROSTER.some(item => !item.passive && !receipt.resolvedFiles.includes(item.path))) {
      fail('incomplete import receipt');
    }
    if (fs.readdirSync(probeRoot).length) fail('import changed its synthetic data directory');
    return Object.freeze({ runtimeRoot: root, sourceFiles: SCHEDULED_BACKUP_RUNTIME_ROSTER.length,
      imported: true, databaseAccess: 'denied', resolvedFiles: Object.freeze(receipt.resolvedFiles) });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(PREFIX)) throw error;
    fail(error instanceof Error ? error.message : String(error));
  } finally {
    // probeChild settles on terminal close, including timeout/error paths.
    if (probeRoot) fs.rmSync(probeRoot, { recursive: true, force: true });
  }
}

// Keep the module graph synchronous: Next's transpiled config loads this ESM
// module via require(). Even an unexecuted top-level await blocks that boundary.
async function runCli() {
  if (process.argv.length !== 4 || process.argv[2] !== '--runtime-root') fail('usage: --runtime-root PATH');
  console.log(JSON.stringify(await assertScheduledBackupRuntime(process.argv[3])));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
