import assert from 'node:assert/strict';
import fs from 'node:fs';
import { gzipSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { physicalFiles, physicalRecord, sha256 } from './launch-bundled-headless-supervisor.mjs';
import { assertNodeRuntime, readNodeContract, standaloneDirectory } from './node-runtime-contract.mjs';

test('accepts only the Node major pinned by .nvmrc and package engines', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-node-contract-'));
    try {
        fs.writeFileSync(path.join(root, '.nvmrc'), '24\n');
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ engines: { node: '>=24 <25' } }));
        const contract = readNodeContract(root);
        assert.deepEqual(contract, { major: 24, engines: '>=24 <25' });
        assert.deepEqual(assertNodeRuntime(contract, { node: '24.18.0', modules: '137' }), {
            version: '24.18.0', moduleVersion: '137',
        });
        assert.throws(() => assertNodeRuntime(contract, { node: '20.20.2', modules: '115' }), /24\.x richiesto/);
        assert.throws(() => assertNodeRuntime(contract, { node: '26.4.0', modules: '147' }), /24\.x richiesto/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('uses the configured Next.js dist directory for standalone artifacts', () => {
    assert.equal(
        standaloneDirectory('/repo', { MEDIFLOW_NEXT_DIST_DIR: '.next-custom' }),
        path.join('/repo', '.next-custom', 'standalone')
    );
});

test('fails closed when .nvmrc and engines drift', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-node-contract-'));
    try {
        fs.writeFileSync(path.join(root, '.nvmrc'), '24\n');
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ engines: { node: '>=20' } }));
        assert.throws(() => readNodeContract(root), /Contratto Node incoerente/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

const sourceRoot = fileURLToPath(new URL('..', import.meta.url));
const nativeContract = new URL('./node-runtime-contract.mjs', import.meta.url).href;

function nativeFixture(t) {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-native-resolution-')));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const root = path.join(directory, 'project');
    const marker = path.join(directory, 'executed');
    writeFixture(path.join(root, 'package.json'), '{}');
    return { directory, root, marker };
}

function writeFixture(file, contents) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents, { mode: 0o644 });
}

function syntheticSqlite(root, marker, value = 1) {
    const packageRoot = path.join(root, 'node_modules/better-sqlite3');
    writeFixture(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'better-sqlite3', main: 'lib/database.js' }));
    writeFixture(path.join(packageRoot, 'lib/database.js'), `
        const fs = require('node:fs');
        fs.appendFileSync(${JSON.stringify(marker)}, 'load\\n');
        module.exports = class {
            constructor(name) { if (name !== ':memory:') throw new Error('Unexpected database'); }
            prepare(sql) { if (sql !== 'select 1 as value') throw new Error('Unexpected probe'); return { get: () => ({ value: ${value} }) }; }
            close() { fs.appendFileSync(${JSON.stringify(marker)}, 'close\\n'); }
        };
    `);
    return packageRoot;
}

function runNative(root) {
    return spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { verifyNativeBinding } from ${JSON.stringify(nativeContract)};
        try { verifyNativeBinding(${JSON.stringify(root)}); }
        catch (error) { process.stderr.write(String(error.message)); process.exitCode = 1; }
    `], { env: {}, encoding: 'utf8', timeout: 10_000 });
}

test('native preflight probes the selected physical local SQLite and closes it', t => {
    const f = nativeFixture(t);
    syntheticSqlite(f.root, f.marker);
    const result = runNative(f.root);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(f.marker, 'utf8'), 'load\nclose\n');
});

test('native preflight retains failed-probe rejection and database closing', t => {
    const f = nativeFixture(t);
    syntheticSqlite(f.root, f.marker, 0);
    const result = runNative(f.root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /SQLite probe failed/);
    assert.equal(fs.readFileSync(f.marker, 'utf8'), 'load\nclose\n');
});

for (const kind of ['missing local package', 'symlinked package', 'symlinked node_modules', 'entry escaping package']) {
    test(`native preflight denies ${kind} before ancestor code executes`, t => {
        const f = nativeFixture(t);
        const ancestor = syntheticSqlite(f.directory, f.marker);
        if (kind === 'symlinked package') {
            fs.mkdirSync(path.join(f.root, 'node_modules'));
            fs.symlinkSync(ancestor, path.join(f.root, 'node_modules/better-sqlite3'));
        } else if (kind === 'symlinked node_modules') {
            fs.symlinkSync(path.join(f.directory, 'node_modules'), path.join(f.root, 'node_modules'));
        } else if (kind === 'entry escaping package') {
            const local = path.join(f.root, 'node_modules/better-sqlite3');
            writeFixture(path.join(local, 'package.json'), JSON.stringify({ name: 'better-sqlite3', main: 'lib/database.js' }));
            fs.mkdirSync(path.join(local, 'lib'));
            fs.symlinkSync(path.join(ancestor, 'lib/database.js'), path.join(local, 'lib/database.js'));
        }
        const result = runNative(f.root);
        assert.equal(result.error, undefined);
        assert.equal(result.status, 1, `${result.stderr}; dependencyExecuted=${fs.existsSync(f.marker)}`);
        assert.equal(fs.existsSync(f.marker), false, 'Unapproved dependency executed');
    });
}

function approvedSharedFixture(t) {
    const f = nativeFixture(t);
    const app = path.join(f.directory, 'MediFlow.app');
    const contents = path.join(app, 'Contents');
    const resources = path.join(contents, 'Resources');
    const web = path.join(resources, 'WebRuntime');
    const runtime = path.join(web, 'HeadlessRuntime');
    const launcher = path.join(resources, 'mediflow-headless-supervisor.mjs');
    const node = { major: 24, version: process.versions.node, moduleVersion: process.versions.modules,
        platform: process.platform, arch: process.arch, ...physicalRecord(process.execPath) };
    const identity = { schemaVersion: 1, revision: 'a'.repeat(40), branch: 'synthetic', worktreeHash: 'fixture',
        sourceFingerprint: `synthetic@${'a'.repeat(40)}:fixture`, buildId: 'synthetic-resolution-only' };
    writeFixture(path.join(web, 'package.json'), '{}');
    writeFixture(path.join(web, 'server.js'), 'throw new Error("Synthetic server must not run");');
    writeFixture(path.join(web, '.next/BUILD_ID'), identity.buildId);
    writeFixture(path.join(web, '.next/required-server-files.json'), '{"config":{}}');
    writeFixture(path.join(web, 'mediflow-build-identity.json'), JSON.stringify(identity));
    writeFixture(path.join(web, 'mediflow-runtime-contract.json'), JSON.stringify({ schemaVersion: 1,
        node: { major: node.major, version: node.version, moduleVersion: node.moduleVersion },
        platform: node.platform, arch: node.arch, betterSqlite3Version: 'synthetic-no-native-binding' }));
    writeFixture(path.join(runtime, '.nvmrc'), '24\n');
    writeFixture(path.join(runtime, 'package.json'), JSON.stringify({ type: 'module', engines: { node: '>=24 <25' } }));
    for (const name of ['scripts/mediflow-headless-supervisor.mjs', 'scripts/node-runtime-contract.mjs', 'scripts/headless-web-server.mjs']) {
        writeFixture(path.join(runtime, name), fs.readFileSync(path.join(sourceRoot, name)));
    }
    writeFixture(path.join(runtime, 'scripts/intelligent-host-mcp-stdio.mjs'), 'throw new Error("No agent execution");');
    writeFixture(path.join(runtime, 'scripts/register-strip-types-loader.mjs'), '// Inert fixture: no agent child.');
    // Only the synthetic .node format is substituted. The real launcher/roster
    // hooks and Supervisor entrypoint execute; application lifetime is inert.
    writeFixture(path.join(runtime, 'scripts/headless-source-loader.mjs'), `
        import { createRequire } from 'node:module';
        import fs from 'node:fs';
        const require = createRequire(import.meta.url);
        require.extensions['.node'] = (module, file) => {
            if (file !== ${JSON.stringify(path.join(contents, 'Frameworks/mediflow-web-better-sqlite3.node'))}) throw new Error('Wrong fixture binding');
            fs.appendFileSync(${JSON.stringify(f.marker)}, 'relocated\\n');
            module.exports = class {
                constructor(name) { if (name !== ':memory:') throw new Error('Wrong database'); }
                prepare(sql) { if (sql !== 'select 1 as value') throw new Error('Wrong probe'); return { get: () => ({ value: 1 }) }; }
                close() { fs.appendFileSync(${JSON.stringify(f.marker)}, 'close\\n'); }
            };
        };
    `);
    writeFixture(path.join(runtime, 'lib/security/portable-supervisor-production.ts'), `
        import fs from 'node:fs';
        export function createPortableSupervisorProductionV1(kind, options) {
            if (kind !== 'mcp' || options.webDirectory !== ${JSON.stringify(web)}) throw new Error('Wrong composition');
            fs.appendFileSync(${JSON.stringify(f.marker)}, 'inert-factory\\n');
            return { closed: Promise.resolve(), terminate() {} };
        }
    `);
    writeFixture(path.join(web, 'node_modules/better-sqlite3/package.json'), JSON.stringify({ main: 'lib/database.js' }));
    writeFixture(path.join(web, 'node_modules/better-sqlite3/lib/database.js'),
        "module.exports = require('../../../../../Frameworks/mediflow-web-better-sqlite3.node');\n");
    writeFixture(path.join(contents, 'Frameworks/mediflow-web-better-sqlite3.node'), 'INERT SYNTHETIC BINDING, NOT NATIVE CODE');
    const roster = { schemaVersion: 1, mode: 'mcp', node, identity,
        files: physicalFiles(contents).map(name => ({ path: name, ...physicalRecord(path.join(contents, name)) })) };
    const bytes = JSON.stringify(roster) + '\n';
    writeFixture(path.join(runtime, 'headless-roster.json'), bytes);
    const template = fs.readFileSync(path.join(sourceRoot, 'scripts/launch-bundled-headless-supervisor.mjs'), 'utf8');
    writeFixture(launcher, template.replace('__MEDIFLOW_HEADLESS_ROSTER_SHA256__', sha256(bytes)));
    const data = path.join(f.directory, 'data'); fs.mkdirSync(data);
    const run = () => spawnSync(process.execPath, [launcher], {
        env: { MEDIFLOW_DATA_DIR: data }, encoding: 'utf8', timeout: 10_000,
    });
    return { ...f, web, runtime, run };
}

test('approved bundled composition selects shared WebRuntime SQLite with a relocated fixture binding', t => {
    const f = approvedSharedFixture(t);
    assert.equal(fs.existsSync(path.join(f.runtime, 'node_modules/better-sqlite3')), false);
    assert.equal(fs.existsSync(path.join(f.web, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node')), false);
    const result = f.run();
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(fs.readFileSync(f.marker, 'utf8'), 'relocated\nclose\ninert-factory\n');
});

test('bundled roster rejects altered shared SQLite before fixture code executes', t => {
    const f = approvedSharedFixture(t);
    fs.appendFileSync(path.join(f.web, 'node_modules/better-sqlite3/lib/database.js'), '// altered');
    const result = f.run();
    assert.equal(result.status, 1);
    assert.equal(fs.existsSync(f.marker), false);
});

for (const kind of ['missing', 'modified', 'other-version']) test(`pinned SQLite rejects ${kind} before dependency code executes`, t => {
    const f = nativeFixture(t), local = syntheticSqlite(f.root, f.marker);
    writeFixture(path.join(local, 'package.json'), JSON.stringify({name:'better-sqlite3',version:kind === 'other-version' ? '0.0.0' : '12.6.2',main:'lib/database.js'}));
    if (kind !== 'missing') writeFixture(path.join(local, 'build/Release/better_sqlite3.node'), 'synthetic unapproved binary');
    const result = spawnSync(process.execPath, ['--input-type=module','-e', `
        import {verifyPinnedNativeBinding} from ${JSON.stringify(nativeContract)};
        verifyPinnedNativeBinding(${JSON.stringify(f.root)});
    `], {encoding:'utf8'});
    assert.notEqual(result.status,0);
    assert.equal(fs.existsSync(f.marker),false);
});

test('npm installation disables dependency scripts while build retains its admission and finalization', () => {
    assert.match(fs.readFileSync(path.join(sourceRoot,'.npmrc'),'utf8'),/^ignore-scripts=true$/mu);
    const scripts = JSON.parse(fs.readFileSync(path.join(sourceRoot,'package.json'),'utf8')).scripts;
    assert.equal(scripts.build, 'node scripts/build-source-runtime.mjs');
    assert.ok(scripts.dev.startsWith(scripts.predev + ' && '));
    assert.ok(scripts.start.startsWith(scripts.prestart + ' && '));
});

test('dependency preparation denies a replaced download before writing or requiring SQLite', t => {
    const f = nativeFixture(t);
    syntheticSqlite(f.root,f.marker);
    writeFixture(path.join(f.root,'.nvmrc'),'24');
    writeFixture(path.join(f.root,'package.json'),JSON.stringify({engines:{node:'>=24 <25'}}));
    writeFixture(path.join(f.root,'node_modules/better-sqlite3/package.json'),JSON.stringify({version:'12.6.2',main:'lib/database.js'}));
    for (const name of ['prepare-dependencies.mjs','node-runtime-contract.mjs']) writeFixture(path.join(f.root,'scripts',name),fs.readFileSync(path.join(sourceRoot,'scripts',name)));
    const loader = path.join(f.root,'download-fixture.mjs');
    writeFixture(loader,`globalThis.fetch = async () => ({ok:true,arrayBuffer:async()=>new TextEncoder().encode('SYNTHETIC REPLACED DOWNLOAD')});`);
    const result = spawnSync(process.execPath,['--import',loader,path.join(f.root,'scripts/prepare-dependencies.mjs')],{encoding:'utf8'});
    assert.notEqual(result.status,0);
    assert.match(result.stderr,/Impronta archivio SQLite non ammessa/u);
    assert.equal(fs.existsSync(f.marker),false);
    assert.equal(fs.existsSync(path.join(f.root,'node_modules/better-sqlite3/build/Release/better_sqlite3.node')),false);
});

for (const fail of [false,true]) test(`build preserves compiler arguments and ordered checks${fail ? ' and stops on failure' : ''}`, t => {
    const f = nativeFixture(t), loader = path.join(f.directory,'build-loader.mjs'), trace = path.join(f.directory,'build-trace.json');
    writeFixture(loader, `
        import cp from 'node:child_process'; import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
        const commands=[];
        cp.execFileSync = (node,args) => {
            commands.push(args); fs.writeFileSync(${JSON.stringify(trace)},JSON.stringify(commands));
            if (${fail} && commands.length === 3) throw new Error('SYNTHETIC_COMPILER_FAILURE');
        };
        syncBuiltinESMExports();
    `);
    const result = spawnSync(process.execPath,['--import',loader,path.join(sourceRoot,'scripts/build-source-runtime.mjs'),'--webpack'],{encoding:'utf8'});
    assert.equal(result.status,fail ? 1 : 0,result.stderr);
    const commands = JSON.parse(fs.readFileSync(trace));
    assert.deepEqual(commands.map(args=>[path.basename(args[0]),...args.slice(1)]), [
        ['build-input-metadata.mjs','--source','.'],['node-runtime-contract.mjs','verify'],['source-runtime.mjs','build','--webpack'],
        ...fail ? [] : [['node-runtime-contract.mjs','write-standalone-manifest'],['check-standalone-runtime-bundle.mjs'],['source-runtime.mjs','prepare']],
    ]);
});

function preparationFixture(t, downloads = ['archive']) {
    const f = nativeFixture(t), local = syntheticSqlite(f.root,f.marker);
    writeFixture(path.join(f.root,'.nvmrc'),'24');
    writeFixture(path.join(f.root,'package.json'),JSON.stringify({engines:{node:'>=24 <25'}}));
    writeFixture(path.join(local,'package.json'),JSON.stringify({version:'12.6.2',main:'lib/database.js'}));
    for (const name of ['prepare-dependencies.mjs','node-runtime-contract.mjs']) writeFixture(path.join(f.root,'scripts',name),fs.readFileSync(path.join(sourceRoot,'scripts',name)));
    const binary = Buffer.from('SYNTHETIC SQLITE PAYLOAD'), header = Buffer.alloc(512);
    header.write('build/Release/better_sqlite3.node');
    header.write(binary.length.toString(8).padStart(11,'0')+'\0',124);
    const archive = path.join(f.directory,'synthetic.tar.gz');
    writeFixture(archive,gzipSync(Buffer.concat([header,binary,Buffer.alloc(1024)])));
    const loader = path.join(f.directory,'prepare-loader.mjs'), output = path.join(local,'build/Release/better_sqlite3.node');
    const trace = path.join(f.directory, 'download-attempts');
    writeFixture(loader,`
        import fs from 'node:fs'; import crypto from 'node:crypto'; import {syncBuiltinESMExports} from 'node:module';
        import {SQLITE_PREBUILDS,sqlitePrebuildTarget} from ${JSON.stringify(pathToFileURL(path.join(f.root,'scripts/node-runtime-contract.mjs')).href)};
        const archive=fs.readFileSync(${JSON.stringify(archive)}), binary=Buffer.from('SYNTHETIC SQLITE PAYLOAD');
        const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
        Object.assign(SQLITE_PREBUILDS[sqlitePrebuildTarget()],{archive:hash(archive),binary:hash(binary)});
        const downloads = ${JSON.stringify(downloads)};
        const signals = new Set();
        globalThis.fetch = async (url, { signal }) => {
            if (signals.has(signal)) throw new Error('Download reused its timeout signal');
            const outcome = downloads[Math.min(signals.size, downloads.length - 1)];
            signals.add(signal);
            fs.appendFileSync(${JSON.stringify(trace)}, '.');
            if (typeof outcome === 'number') return { ok: false, status: outcome, body: new ReadableStream() };
            if (outcome === 'timeout') throw new DOMException('Synthetic request timed out', 'TimeoutError');
            if (outcome === 'body-reset') {
                return new Response(new ReadableStream({
                    start(controller) { controller.enqueue(archive.subarray(0, 10)); },
                    pull() { throw new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } }); },
                }));
            }
            if (outcome === 'altered') return new Response(Buffer.from('SYNTHETIC REPLACED DOWNLOAD'));
            if (outcome === 'archive') return new Response(archive);
            throw new TypeError('fetch failed', { cause: Object.assign(new Error(outcome), { code: outcome }) });
        };
        if(process.env.MEDIFLOW_FIXTURE_RENAME_DENIED==='1') fs.renameSync=()=>{throw new Error('SYNTHETIC_RENAME_DENIED');};
        syncBuiltinESMExports();
    `);
    return {
        ...f, local, binary, output,
        attempts: () => fs.statSync(trace).size,
        run: env => spawnSync(process.execPath, ['--import', pathToFileURL(loader).href, path.join(f.root, 'scripts/prepare-dependencies.mjs')], {
            env: { ...process.env, ...env }, encoding: 'utf8', timeout: 10_000,
        }),
    };
}

for (const failure of ['UND_ERR_CONNECT_TIMEOUT', 'ECONNRESET', 'timeout', 'body-reset', 408, 429, 503, 618]) {
    test(`dependency preparation retries ${failure} and installs a verified archive`, t => {
        const f = preparationFixture(t, [failure, 'archive']);
        const result = f.run();
        assert.equal(result.status, 0, result.stderr);
        assert.equal(f.attempts(), 2);
        assert.match(result.stdout, /SHA-256 verificato/u);
        assert.deepEqual(fs.readFileSync(f.output), f.binary);
        assert.deepEqual(fs.readdirSync(path.dirname(f.output)), ['better_sqlite3.node']);
    });
}

for (const [failure, diagnostic] of [[618, /HTTP 618/u], ['UND_ERR_CONNECT_TIMEOUT', /UND_ERR_CONNECT_TIMEOUT/u]]) {
    test(`dependency preparation reports exhausted retries for ${failure}`, t => {
        const f = preparationFixture(t, [failure]);
        const result = f.run();
        assert.equal(result.status, 1, result.stderr);
        assert.equal(f.attempts(), 3);
        assert.match(result.stderr, /Download SQLite fallito dopo 3 tentativi/u);
        assert.match(result.stderr, diagnostic);
        assert.equal(fs.existsSync(path.join(f.local, 'build')), false);
        assert.equal(fs.existsSync(f.marker), false);
    });
}

for (const [failure, diagnostic] of [[404, /HTTP 404/u], ['ENOTFOUND', /ENOTFOUND/u]]) {
    test(`dependency preparation stops immediately on ${failure}`, t => {
        const f = preparationFixture(t, [failure, 'archive']);
        const result = f.run();
        assert.equal(result.status, 1, result.stderr);
        assert.equal(f.attempts(), 1);
        assert.match(result.stderr, diagnostic);
        assert.equal(fs.existsSync(path.join(f.local, 'build')), false);
        assert.equal(fs.existsSync(f.marker), false);
    });
}

test('dependency preparation rejects an altered archive after retry without a further download', t => {
    const f = preparationFixture(t, [618, 'altered', 'archive']);
    const result = f.run();
    assert.equal(result.status, 1, result.stderr);
    assert.equal(f.attempts(), 2);
    assert.match(result.stderr, /Impronta archivio SQLite non ammessa/u);
    assert.equal(fs.existsSync(path.join(f.local, 'build')), false);
    assert.equal(fs.existsSync(f.marker), false);
});

for (const kind of ['dangling-symlink','symlink','hardlink']) test(`dependency preparation refuses ${kind} without changing outside files`, t => {
    const f=preparationFixture(t), outside=path.join(f.directory,'outside.txt'), sentinel='SYNTHETIC OUTSIDE SENTINEL';
    fs.mkdirSync(path.dirname(f.output),{recursive:true});
    if(kind!=='dangling-symlink') writeFixture(outside,sentinel);
    if(kind==='hardlink') fs.linkSync(outside,f.output); else fs.symlinkSync(outside,f.output,'file');
    const result=f.run();
    if(kind==='dangling-symlink') assert.equal(fs.existsSync(outside),false,'dangling symlink must not create an outside file');
    else assert.equal(fs.readFileSync(outside,'utf8'),sentinel,'outside inode must remain unchanged');
    assert.notEqual(result.status,0,result.stderr);
    assert.equal(fs.existsSync(f.marker),false,'unapproved destination must not load dependency code');
    assert.equal(fs.lstatSync(f.output).isSymbolicLink(),kind!=='hardlink');
    if(kind==='hardlink') assert.equal(fs.lstatSync(outside).nlink,2);
    assert.deepEqual(fs.readdirSync(path.dirname(f.output)),['better_sqlite3.node']);
});

test('dependency preparation refuses a linked parent without creating outside directories', t => {
    const f=preparationFixture(t), outside=path.join(f.directory,'outside'); fs.mkdirSync(outside);
    fs.symlinkSync(outside,path.join(f.local,'build'),process.platform==='win32'?'junction':'dir');
    const result=f.run();
    assert.deepEqual(fs.readdirSync(outside),[],'linked parent must not create an outside Release directory');
    assert.notEqual(result.status,0); assert.equal(fs.existsSync(f.marker),false);
});

for(const existing of [false,true]) test(`dependency preparation promotes a verified exclusive file${existing?' over an existing regular file':''}`, t=>{
    const f=preparationFixture(t);
    if(existing) writeFixture(f.output,'SYNTHETIC OLD BINDING');
    const before=existing?fs.statSync(f.output):null, result=f.run();
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(fs.readFileSync(f.output),f.binary);
    assert.equal(fs.lstatSync(f.output).nlink,1);
    if(before) assert.notEqual(fs.statSync(f.output).ino,before.ino,'the old inode must never be truncated');
    assert.equal(fs.readFileSync(f.marker,'utf8'),'load\nclose\n');
    assert.deepEqual(fs.readdirSync(path.dirname(f.output)),['better_sqlite3.node']);
});

test('dependency preparation preserves the old destination and removes its temporary after rename failure',t=>{
    const f=preparationFixture(t), sentinel='SYNTHETIC OLD BINDING'; writeFixture(f.output,sentinel);
    const result=f.run({MEDIFLOW_FIXTURE_RENAME_DENIED:'1'});
    assert.equal(fs.readFileSync(f.output,'utf8'),sentinel);
    assert.notEqual(result.status,0); assert.match(result.stderr,/SYNTHETIC_RENAME_DENIED/u);
    assert.equal(fs.existsSync(f.marker),false);
    assert.deepEqual(fs.readdirSync(path.dirname(f.output)),['better_sqlite3.node']);
});
