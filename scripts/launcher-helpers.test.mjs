#!/usr/bin/env node
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    classifyRevisionPayload,
    checkNode,
    hashWorktreeStatus,
    inspectPort,
    knownMainUpdates,
    probeRunningInstance,
    readProductIdentity,
    waitForInstanceAndOpen,
} from './launcher-helpers.mjs';

import { initializeWindowsSystemCommand } from './windows-system-command.mjs';
initializeWindowsSystemCommand();

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('the launcher build receives the standalone PDF smoke inputs without passing them to the Web', () => {
    const output = path.join(tmpdir(), 'synthetic document smoke');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { launcherBuildEnvironment, launcherRuntimeEnvironment } from './scripts/launcher-child-env.mjs';
        const build = launcherBuildEnvironment();
        const web = launcherRuntimeEnvironment();
        process.stdout.write(JSON.stringify({
            output: build.MEDIFLOW_PDF_SMOKE_OUTPUT_DIR,
            timings: build.MEDIFLOW_PDF_SMOKE_TIMINGS,
            leaksToWeb: 'MEDIFLOW_PDF_SMOKE_OUTPUT_DIR' in web || 'MEDIFLOW_PDF_SMOKE_TIMINGS' in web,
        }));
    `], {
        cwd: repoRoot, encoding: 'utf8',
        env: { ...process.env, MEDIFLOW_PDF_SMOKE_OUTPUT_DIR: output, MEDIFLOW_PDF_SMOKE_TIMINGS: '1' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { output, timings: '1', leaksToWeb: false });
});

test('the Web runtime receives the local promemoria profiles and their qualification, the build does not', () => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { launcherBuildEnvironment, launcherRuntimeEnvironment } from './scripts/launcher-child-env.mjs';
        const names = ['MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES', 'MEDIFLOW_DOSSIER_QUALIFIED_PRESCRIPTION_PROFILES'];
        process.stdout.write(JSON.stringify({
            web: names.map(name => launcherRuntimeEnvironment()[name]),
            build: names.filter(name => name in launcherBuildEnvironment()),
        }));
    `], {
        cwd: repoRoot, encoding: 'utf8',
        env: { ...process.env, MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES: '[]', MEDIFLOW_DOSSIER_QUALIFIED_PRESCRIPTION_PROFILES: 'synthetic:v1@0' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { web: ['[]', 'synthetic:v1@0'], build: [] });
});

function fixtureImportArguments(loader, options) {
    return ['--import', pathToFileURL(loader, options).href];
}

test('fixture preloads accept Windows drive paths and reserved filename characters', t => {
    const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-preload-')));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const loader = path.join(directory, 'loader #% name.mjs');
    writeFileSync(loader, 'globalThis.fixturePreloaded = true;');
    const loaded = spawnSync(process.execPath, [...fixtureImportArguments(loader), '-e',
        'if (globalThis.fixturePreloaded !== true) process.exitCode = 7;'], { encoding: 'utf8' });
    assert.equal(loaded.status, 0, loaded.stderr);
    const windowsPath = 'C:\\synthetic fixture\\loader #% name.mjs';
    const args = fixtureImportArguments(windowsPath, { windows: true });
    assert.deepEqual(args, ['--import', 'file:///C:/synthetic%20fixture/loader%20%23%25%20name.mjs']);
    const rejected = spawnSync(process.execPath, ['--import', windowsPath, '-e', ''], { encoding: 'utf8' });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /ERR_UNSUPPORTED_ESM_URL_SCHEME/u);
});

function launcherReceiptFile(directory) {
    const active = path.join(directory, 'active');
    const generations = existsSync(active) ? readdirSync(active).filter(name => /^owner-[a-f0-9]{32}$/u.test(name)) : [];
    return generations.length === 1 ? path.join(active, generations[0], 'instance.json') : path.join(directory, 'instance.json');
}

function launcherCrashFixture(t) {
    const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-launcher-crash-')));
    const lock = path.join(directory, 'lock');
    const children = [];
    t.after(async () => {
        for (const { child, closed } of children) {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            await closed;
        }
        rmSync(directory, { recursive: true, force: true });
    });
    function start(pauseAt = '', release = false, legacy = false) {
        const gate = path.join(directory, crypto.randomUUID() + '.resume');
        const child = spawn(process.execPath, ['--input-type=module', '-e', `
            import fs from 'node:fs';
            import path from 'node:path';
            import {initializeWindowsSystemCommand} from ${JSON.stringify(new URL('./windows-system-command.mjs',import.meta.url).href)};
            initializeWindowsSystemCommand();
            import cp from 'node:child_process';
            import { syncBuiltinESMExports } from 'node:module';
            const identityQueries = [], query = cp.spawnSync;
            cp.spawnSync = (executable, args, options) => {
                const started = performance.now(), result = query(executable, args, options);
                if (process.platform === 'win32' && args?.at(-1)?.includes('Get-Process -Id ')) identityQueries.push({
                    elapsedMs: performance.now() - started, timeout: options.timeout, status: result.status,
                    signal: result.signal, error: result.error?.code,
                    stdout: String(result.stdout ?? '').slice(0, 512), stderr: String(result.stderr ?? '').slice(0, 1024),
                });
                return result;
            };
            const directory = ${JSON.stringify(lock)}, pauseAt = ${JSON.stringify(pauseAt)};
            const output = value => fs.writeSync(1, JSON.stringify(value) + '\\n');
            let paused = false;
            const pause = () => {
                if (paused) return;
                paused = true; output({ type: 'paused', at: pauseAt });
                while (!fs.existsSync(${JSON.stringify(gate)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
            };
            const mkdir = fs.mkdirSync, rename = fs.renameSync, remove = fs.rmSync, link = fs.linkSync, unlink = fs.unlinkSync;
            fs.mkdirSync = (name, ...args) => {
                const result = mkdir(name, ...args);
                if (pauseAt === 'prepare' && (name === directory + '.recovery' || String(name).startsWith(directory + '.candidate-'))) pause();
                if (pauseAt === 'publish' && name === directory) pause();
                return result;
            };
            fs.renameSync = (source, target) => {
                const detach = (path.dirname(source) === path.join(directory, 'active') && path.basename(source).startsWith('owner-')) || source === path.join(directory, 'active');
                if (pauseAt === 'before-detach' && detach) pause();
                const result = rename(source, target);
                if (pauseAt === 'publish' && (target === directory || target === path.join(directory, 'active'))) pause();
                if (pauseAt === 'migration' && target === path.join(directory, 'protocol.json')) pause();
                if ((pauseAt === 'after-detach' || pauseAt === 'cleanup') && detach) pause();
                return result;
            };
            fs.rmSync = (name, ...args) => {
                const result = remove(name, ...args);
                if (pauseAt === 'cleanup' && name === path.join(directory, 'instance.json')) pause();
                return result;
            };
            fs.linkSync = (source, target) => {
                if (pauseAt === 'before-guard' && target === directory + '.recovery') pause();
                const result = link(source, target);
                if (pauseAt === 'guard' && target === directory + '.recovery') pause();
                return result;
            };
            fs.unlinkSync = name => {
                const result = unlink(name);
                if (pauseAt === 'legacy-unlinked' && name === path.join(directory, 'instance.json')) pause();
                return result;
            };
            syncBuiltinESMExports();
            const launcher = await import(${JSON.stringify(new URL('./mediflow.mjs', import.meta.url).href)});
            const keepAlive = setInterval(() => {}, 1000);
            try {
                let ownership;
                if (${legacy}) {
                    fs.mkdirSync(directory + '.recovery');
                    fs.mkdirSync(directory);
                    const receipt = { pid: process.pid, checkoutPath: ${JSON.stringify(repoRoot)} };
                    fs.writeFileSync(path.join(directory, 'instance.json'), JSON.stringify(receipt), { mode: 0o600, flag: 'wx' });
                    fs.rmdirSync(directory + '.recovery');
                    ownership = { claimed: true, receipt };
                } else ownership = launcher.claimLauncher(directory, ${JSON.stringify({ checkoutPath: repoRoot })}, { reuseLive: true });
                output({ type: 'result', ...ownership });
                if (${release}) { launcher.releaseLauncher(ownership); output({ type: 'released' }); }
            } catch (error) { output({ type: 'result', error: error.message, code: error.code, identityQueries }); }
            process.once('disconnect', () => clearInterval(keepAlive));
        `], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
        const closed = once(child, 'close'); children.push({ child, closed });
        const events = [], waiting = [];
        let buffer = '', stderr = '';
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.stdout.on('data', chunk => {
            buffer += chunk;
            while (buffer.includes('\n')) {
                const end = buffer.indexOf('\n'), event = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
                if (waiting.length) waiting.shift()(event); else events.push(event);
            }
        });
        return { child, closed, next: () => events.length ? Promise.resolve(events.shift()) : new Promise(resolve => waiting.push(resolve)),
            resume: () => writeFileSync(gate, ''), stderr: () => stderr };
    }
    return { directory, lock, start };
}

for (const phase of ['prepare', 'guard', 'publish']) test(`SIGKILL during launcher ${phase} cannot strand acquisition`, { timeout: 15000 }, async t => {
    const f = launcherCrashFixture(t), owner = f.start(phase);
    assert.deepEqual(await owner.next(), { type: 'paused', at: phase });
    owner.child.kill('SIGKILL'); await owner.closed;
    t.diagnostic(JSON.stringify({ phase, signal: owner.child.signalCode, entries: readdirSync(f.directory),
        canonical: existsSync(f.lock) ? readdirSync(f.lock) : null }));
    assert.equal(claimLauncher(f.lock, { checkoutPath: repoRoot }).claimed, true);
});

test('SIGKILL after publishing into an initialized protocol container remains recoverable', { timeout: 15000 }, async t => {
    const f = launcherCrashFixture(t); releaseLauncher(claimLauncher(f.lock, { checkoutPath: repoRoot }));
    const owner = f.start('publish'); assert.equal((await owner.next()).type, 'paused');
    owner.child.kill('SIGKILL'); await owner.closed;
    assert.equal(claimLauncher(f.lock, { checkoutPath: repoRoot }).claimed, true);
});

for (const phase of ['prepare', 'publish']) test(`a legacy launcher paused during ${phase} remains protected even after its unexplained disappearance`, { timeout: 15000 }, async t => {
    const f = launcherCrashFixture(t), owner = f.start(phase, false, true);
    assert.equal((await owner.next()).type, 'paused');
    const before = readdirSync(f.directory).sort();
    assert.throws(() => claimLauncher(f.lock, { checkoutPath: repoRoot }), /Stato legacy.*quiescenza/u);
    assert.deepEqual(readdirSync(f.directory).sort(), before);
    assert.equal(owner.child.exitCode, null);
    owner.child.kill('SIGKILL'); await owner.closed;
    assert.throws(() => claimLauncher(f.lock, { checkoutPath: repoRoot }), /Stato legacy.*quiescenza/u);
    assert.deepEqual(readdirSync(f.directory).sort(), before);
    if (phase === 'publish') assert.deepEqual(readdirSync(f.lock), []);
});

test('legacy interrupted cleanup and partial receipts require verified quiescence', t => {
    const f = launcherCrashFixture(t); mkdirSync(f.lock);
    assert.throws(() => claimLauncher(f.lock, { checkoutPath: repoRoot }), /Stato legacy.*quiescenza/u);
    assert.deepEqual(readdirSync(f.lock), []);
    const file = path.join(f.lock, 'instance.json'); writeFileSync(file, '{"pid":');
    assert.throws(() => claimLauncher(f.lock, { checkoutPath: repoRoot }), /Stato legacy.*quiescenza/u);
    assert.equal(readFileSync(file, 'utf8'), '{"pid":');
    assert.equal(existsSync(f.lock + '.recovery'), false);
});

test('the complete protocol marker prevents an older launcher from acquiring its anonymous mutex', { timeout: 15000 }, async t => {
    const f = launcherCrashFixture(t), owned = claimLauncher(f.lock, { checkoutPath: repoRoot });
    const legacy = f.start('', false, true), result = await legacy.next();
    assert.equal(result.code, 'EEXIST'); assert.notEqual(result.claimed, true);
    assert.equal(JSON.parse(readFileSync(owned.receiptFile)).pid, process.pid);
});

test('a legacy acquisition that wins the protocol race remains the only writer', { timeout: 15000 }, async t => {
    const f = launcherCrashFixture(t), incoming = f.start('before-guard'); assert.equal((await incoming.next()).type, 'paused');
    const legacy = f.start('prepare', false, true); assert.equal((await legacy.next()).type, 'paused');
    incoming.resume(); const denied = await incoming.next();
    assert.match(denied.error, /Stato legacy.*quiescenza/u); assert.notEqual(denied.claimed, true);
    legacy.resume(); const owned = await legacy.next(); assert.equal(owned.claimed, true);
    const current = claimLauncher(f.lock, { checkoutPath: repoRoot }, { reuseLive: true });
    assert.equal(current.claimed, false); assert.equal(current.receipt.pid, legacy.child.pid);
});

test('hard-link aliases of generation ownership and receipt remain denied', t => {
    const f = launcherCrashFixture(t), owned = claimLauncher(f.lock, { checkoutPath: repoRoot });
    for (const file of [owned.receiptFile, path.join(path.dirname(owned.receiptFile), 'owner.json')]) {
        const alias = path.join(f.directory, 'alias'); linkSync(file, alias);
        try { assert.throws(() => claimLauncher(f.lock, { checkoutPath: repoRoot }), /non valido/u); }
        finally { rmSync(alias); }
    }
});

test('an unavailable OS identity query cannot reclaim a live complete generation', t => {
    const f = launcherCrashFixture(t), owned = claimLauncher(f.lock, { checkoutPath: repoRoot });
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict'; import fs from 'node:fs'; import cp from 'node:child_process';
        import { registerHooks, syncBuiltinESMExports } from 'node:module';
        registerHooks({load(url,context,next) {
            if(url === ${JSON.stringify(new URL('./windows-launcher-bootstrap/index.mjs',import.meta.url).href)}) return {format:'module',shortCircuit:true,source:
                'import {loadSystemDirectoryBinding as real} from '+${JSON.stringify(JSON.stringify(new URL('./windows-launcher-bootstrap/index.mjs?original',import.meta.url).href))}+';export const loadSystemDirectoryBinding=()=>{const binding=real();return {...binding,getProcessCreationTimeTicks:pid=>{if(pid==='+${process.pid}+')throw new Error("SYNTHETIC_OWNER_QUERY_DENIED");return binding.getProcessCreationTimeTicks(pid);}}};'};
            return next(url,context);
        }});
        const {initializeWindowsSystemCommand}=await import(${JSON.stringify(new URL('./windows-system-command.mjs',import.meta.url).href)});
        initializeWindowsSystemCommand();
        const { claimLauncher } = await import(${JSON.stringify(new URL('./mediflow.mjs', import.meta.url).href)});
        const read = fs.readFileSync, run = cp.spawnSync, owner = ${process.pid};
        fs.readFileSync = (file, ...args) => {
            if (file === '/proc/' + owner + '/stat') throw Object.assign(new Error('synthetic inaccessible process'), { code: 'EPERM' });
            return read(file, ...args);
        };
        cp.spawnSync = (file, args, ...rest) => {
            if (args?.includes(String(owner)) || args?.some(arg => String(arg).includes('Get-Process -Id ' + owner + ')'))) return { status: 1, stdout: '' };
            return run(file, args, ...rest);
        };
        syncBuiltinESMExports();
        const ownership = claimLauncher(${JSON.stringify(f.lock)}, { checkoutPath: ${JSON.stringify(repoRoot)} }, { reuseLive: true });
        assert.equal(ownership.claimed, false); assert.equal(ownership.receipt.pid, owner);
    `], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(owned.receiptFile)).pid, process.pid);
});

test('six recoverers of a dead complete generation admit exactly one writer', { timeout: 30000 }, async t => {
    const f = launcherCrashFixture(t), dead = f.start();
    assert.equal((await dead.next()).claimed, true); dead.child.kill('SIGKILL'); await dead.closed;
    const contenders = Array.from({ length: 6 }, () => f.start());
    const results = await Promise.all(contenders.map(async contender => ({ ...await contender.next(), pid: contender.child.pid })));
    const winners = results.filter(result => result.claimed);
    assert.equal(winners.length, 1, JSON.stringify(results));
    assert.equal(JSON.parse(readFileSync(winners[0].receiptFile)).pid, winners[0].pid);
});

for (const phase of ['migration', 'legacy-unlinked']) test(`SIGKILL during legacy ${phase} keeps the verified dead owner recoverable`, { timeout: 15000 }, async t => {
    const f = launcherCrashFixture(t); mkdirSync(f.lock);
    atomicJson(path.join(f.lock, 'instance.json'), { pid: 2147483647, checkoutPath: repoRoot });
    const recovering = f.start(phase); assert.equal((await recovering.next()).type, 'paused');
    recovering.child.kill('SIGKILL'); await recovering.closed;
    assert.equal(claimLauncher(f.lock, { checkoutPath: repoRoot }).claimed, true);
});

test('publication primitives reject an existing populated directory and an existing protocol guard', t => {
    const f = launcherCrashFixture(t), source = path.join(f.directory, 'prepared'), target = path.join(f.directory, 'occupied');
    mkdirSync(source); mkdirSync(target); writeFileSync(path.join(source, 'complete'), 'new'); writeFileSync(path.join(target, 'owner'), 'live');
    assert.throws(() => renameSync(source, target));
    assert.equal(readFileSync(path.join(target, 'owner'), 'utf8'), 'live');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs';
        const prepared = ${JSON.stringify(path.join(source, 'complete'))}, guard = ${JSON.stringify(path.join(f.directory, 'guard'))};
        fs.linkSync(prepared, guard);
        try { fs.linkSync(prepared, guard); process.exitCode = 1; }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        if (fs.readFileSync(guard, 'utf8') !== 'new') process.exitCode = 2;
    `], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
});

test('missing and partial receipts preserve a live generation and recover only after its death', { timeout: 30000 }, async t => {
    const f = launcherCrashFixture(t);
    for (const mode of ['missing', 'partial', 'empty-object', 'incomplete-object']) {
        const owner = f.start(), original = await owner.next();
        assert.equal(original.claimed, true);
        if (mode === 'missing') rmSync(original.receiptFile);
        else writeFileSync(original.receiptFile, mode === 'partial' ? '{"pid":' : mode === 'empty-object' ? '{}' : JSON.stringify({ pid: owner.child.pid }));
        const current = claimLauncher(f.lock, { checkoutPath: repoRoot }, { reuseLive: true });
        assert.equal(current.claimed, false);
        assert.equal(current.receipt.pid, owner.child.pid);
        owner.child.kill('SIGKILL'); await owner.closed;
        const next = claimLauncher(f.lock, { checkoutPath: repoRoot });
        assert.equal(next.claimed, true);
        assert.notEqual(next.generation, original.generation);
        releaseLauncher(next);
    }
});

test('a live owner paused immediately after publication cannot be replaced', { timeout: 15000 }, async t => {
    const f = launcherCrashFixture(t), owner = f.start('publish');
    assert.equal((await owner.next()).type, 'paused');
    const current = claimLauncher(f.lock, { checkoutPath: repoRoot }, { reuseLive: true });
    assert.equal(current.claimed, false); assert.equal(current.receipt.pid, owner.child.pid);
    owner.resume(); assert.equal((await owner.next()).claimed, true);
});

test('a delayed recoverer cannot detach the replacement live generation', { timeout: 30000 }, async t => {
    const f = launcherCrashFixture(t), dead = f.start();
    assert.equal((await dead.next()).claimed, true); dead.child.kill('SIGKILL'); await dead.closed;
    const delayed = f.start('before-detach');
    assert.equal((await delayed.next()).type, 'paused');
    const replacement = f.start(), published = await replacement.next();
    assert.equal(published.claimed, true);
    delayed.resume();
    const result = await delayed.next();
    assert.equal(result.claimed, false, JSON.stringify(result));
    assert.equal(result.receipt.pid, replacement.child.pid);
    assert.equal(JSON.parse(readFileSync(published.receiptFile)).pid, replacement.child.pid);
});

test('SIGKILL after recovery detaches a dead generation leaves acquisition recoverable', { timeout: 30000 }, async t => {
    const f = launcherCrashFixture(t), dead = f.start();
    assert.equal((await dead.next()).claimed, true); dead.child.kill('SIGKILL'); await dead.closed;
    const recovering = f.start('after-detach');
    assert.equal((await recovering.next()).type, 'paused');
    recovering.child.kill('SIGKILL'); await recovering.closed;
    assert.equal(claimLauncher(f.lock, { checkoutPath: repoRoot }).claimed, true);
});

test('SIGKILL during generation cleanup does not strand the next acquisition', { timeout: 15000 }, async t => {
    const f = launcherCrashFixture(t), owner = f.start('cleanup', true);
    assert.equal((await owner.next()).claimed, true);
    assert.equal((await owner.next()).type, 'paused');
    owner.child.kill('SIGKILL'); await owner.closed;
    assert.equal(claimLauncher(f.lock, { checkoutPath: repoRoot }).claimed, true);
});

test('delayed cleanup cannot remove a replacement live generation', { timeout: 30000 }, async t => {
    const f = launcherCrashFixture(t), owner = f.start('cleanup', true);
    assert.equal((await owner.next()).claimed, true); assert.equal((await owner.next()).type, 'paused');
    const replacement = f.start(), published = await replacement.next(); assert.equal(published.claimed, true);
    owner.resume(); assert.equal((await owner.next()).type, 'released');
    assert.equal(JSON.parse(readFileSync(published.receiptFile)).pid, replacement.child.pid);
    assert.equal(claimLauncher(f.lock, { checkoutPath: repoRoot }, { reuseLive: true }).claimed, false);
});

test('known updates stop an older main, but do not block an updated or development checkout', (t) => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'mediflow-launcher-git-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'Synthetic');
    git('config', 'user.email', 'synthetic@example.invalid');
    git('commit', '--allow-empty', '-m', 'first');
    const earlier = git('rev-parse', 'HEAD');
    assert.equal(knownMainUpdates(cwd), 0, 'a source archive without an upstream can still start');
    git('commit', '--allow-empty', '-m', 'update');
    git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));
    git('remote', 'add', 'origin', cwd);
    git('config', 'branch.main.remote', 'origin');
    git('config', 'branch.main.merge', 'refs/heads/main');
    git('reset', '--hard', earlier);
    assert.equal(knownMainUpdates(cwd), 1);
    const denied = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/launcher-helpers.mjs'), 'check-source-current'], { cwd, encoding: 'utf8' });
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /git pull --ff-only/);
    git('switch', '-c', 'codex/synthetic-development');
    assert.equal(knownMainUpdates(cwd), 0);
    git('switch', 'main');
    git('merge', '--ff-only', 'origin/main');
    assert.equal(knownMainUpdates(cwd), 0);
});

test('product identity reports the exact checkout, version, and source fingerprint', () => {
    const identity = readProductIdentity(repoRoot);
    assert.equal(identity.version, '0.9.1');
    assert.equal(identity.checkoutPath, repoRoot);
    assert.equal(identity.sourceFingerprint, `${identity.branch}@${identity.revision}:${identity.worktreeHash}`);
});

test('worktree hash matches the server algorithm and ignores edge whitespace', () => {
    const status = ' M MediFlow.sh\n?? scripts/launcher-helpers.test.mjs\n';
    const expected = crypto.createHash('sha1').update(status.trim()).digest('hex').slice(0, 12);
    assert.equal(hashWorktreeStatus(status), expected);
    assert.equal(hashWorktreeStatus('  \n'), 'clean');
});

test('revision classification reuses only an exact MediFlow source fingerprint', () => {
    const payload = { revision: 'abc123', sourceFingerprint: 'main@abc123:clean', fingerprint: 'runtime' };
    assert.deepEqual(classifyRevisionPayload(payload, payload.sourceFingerprint), {
        ok: true, revision: 'abc123', sourceFingerprint: payload.sourceFingerprint,
    });
    assert.equal(classifyRevisionPayload(payload, 'other@def456:clean').reason, 'source-mismatch');
    assert.equal(classifyRevisionPayload({ sourceFingerprint: payload.sourceFingerprint }, payload.sourceFingerprint).reason, 'not-mediflow');
});

test('running-instance probe calls the revision endpoint and fails closed', async () => {
    const requested = [];
    const matchingFetch = async (url) => {
        requested.push(String(url));
        return new Response(JSON.stringify({ revision: 'abc123', sourceFingerprint: 'main@abc123:clean', fingerprint: 'runtime' }));
    };
    assert.equal((await probeRunningInstance('http://localhost:3000', 'main@abc123:clean', matchingFetch)).ok, true);
    assert.equal(requested[0], 'http://localhost:3000/api/system/revision');

    const foreignFetch = async () => new Response('<html>not MediFlow</html>');
    assert.equal((await probeRunningInstance('http://127.0.0.1:3000', 'main@abc123:clean', foreignFetch)).reason, 'unreachable-or-invalid');
    assert.equal((await probeRunningInstance('http://example.com:3000', 'main@abc123:clean', matchingFetch)).reason, 'url-not-allowed');
});

test('port inspection distinguishes free, occupied, and unknown', () => {
    const occupied = inspectPort(3000, {
        platform: 'darwin',
        spawnSyncImpl: () => ({ status: 0, stdout: 'p4242\n', stderr: '' }),
    });
    assert.deepEqual(occupied, { state: 'occupied', pid: '4242', reason: '' });

    const free = inspectPort(3000, {
        platform: 'darwin',
        spawnSyncImpl: () => ({ status: 1, stdout: '', stderr: '' }),
    });
    assert.deepEqual(free, { state: 'free', pid: '', reason: '' });

    const unknown = inspectPort(3000, {
        platform: 'darwin',
        spawnSyncImpl: () => ({ status: null, stdout: '', stderr: '', error: new Error('lsof unavailable') }),
    });
    assert.deepEqual(unknown, { state: 'unknown', pid: '', reason: 'lsof unavailable' });

    const windowsOccupied = inspectPort(3000, {
        platform: 'win32',
        spawnSyncImpl: () => ({
            status: 0,
            stdout: '  TCP    0.0.0.0:3000    0.0.0.0:0    LISTENING    7654\r\n',
            stderr: '',
        }),
    });
    assert.deepEqual(windowsOccupied, { state: 'occupied', pid: '7654', reason: '' });

    const windowsUnknown = inspectPort(3000, {
        platform: 'win32',
        spawnSyncImpl: () => ({ status: 1, stdout: '', stderr: 'access denied' }),
    });
    assert.deepEqual(windowsUnknown, { state: 'unknown', pid: '', reason: 'access denied' });
    assert.equal(inspectPort(0).state, 'unknown');
});

test('Linux inspection falls back to ss without treating a missing PID as free', () => {
    const commands = [];
    const result = inspectPort(3000, {
        platform: 'linux',
        spawnSyncImpl: (command) => {
            commands.push(command);
            if (command === 'lsof') return { status: null, stdout: '', stderr: '', error: new Error('missing') };
            return { status: 0, stdout: 'LISTEN 0 511 0.0.0.0:3000 0.0.0.0:*\n', stderr: '' };
        },
    });
    assert.deepEqual(commands, ['lsof', 'ss']);
    assert.deepEqual(result, { state: 'occupied', pid: '', reason: '' });
});

test('readiness polling opens only after an exact fingerprint match', async () => {
    let elapsedMs = 0;
    let probeCount = 0;
    const events = [];
    const result = await waitForInstanceAndOpen('http://localhost:3000', 'main@abc123:clean', {
        timeoutMs: 500,
        intervalMs: 100,
        now: () => elapsedMs,
        sleep: async (milliseconds) => { elapsedMs += milliseconds; },
        probe: async () => {
            probeCount += 1;
            events.push(`probe-${probeCount}`);
            if (probeCount < 3) return { ok: false, reason: 'source-mismatch' };
            return { ok: true, revision: 'abc123', sourceFingerprint: 'main@abc123:clean' };
        },
        open: (url) => {
            events.push(`open-${url}`);
            return 0;
        },
    });

    assert.equal(result.ok, true);
    assert.equal(result.browserOpened, true);
    assert.equal(result.attempts, 3);
    assert.deepEqual(events, [
        'probe-1',
        'probe-2',
        'probe-3',
        'open-http://localhost:3000',
    ]);
});

test('a free-port race ending in a mismatched listener times out without opening', async () => {
    const initial = inspectPort(3000, {
        platform: 'darwin',
        spawnSyncImpl: () => ({ status: 1, stdout: '', stderr: '' }),
    });
    assert.equal(initial.state, 'free');

    let elapsedMs = 0;
    let openCount = 0;
    const result = await waitForInstanceAndOpen('http://localhost:3000', 'main@abc123:clean', {
        timeoutMs: 200,
        intervalMs: 100,
        now: () => elapsedMs,
        sleep: async (milliseconds) => { elapsedMs += milliseconds; },
        probe: async () => ({ ok: false, reason: 'source-mismatch' }),
        open: () => { openCount += 1; return 0; },
    });

    assert.deepEqual(result, {
        ok: false,
        reason: 'timeout',
        lastReason: 'source-mismatch',
        attempts: 3,
        browserOpened: false,
    });
    assert.equal(openCount, 0);
});

test('a verified instance stays valid when the local browser cannot be opened', async () => {
    const result = await waitForInstanceAndOpen('http://localhost:3000', 'main@abc123:clean', {
        probe: async () => ({ ok: true, revision: 'abc123', sourceFingerprint: 'main@abc123:clean' }),
        open: () => 1,
    });

    assert.equal(result.ok, true);
    assert.equal(result.reason, 'browser-open-failed');
    assert.equal(result.browserOpened, false);
});


import http from 'node:http';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { atomicJson, buildDecision, claimLauncher, releaseLauncher, findExistingInstance, needsTextMenu, parseArguments, requireFreePort, selectChoice, stopOwnedChild, textualChoice } from './mediflow.mjs';
import { createChoiceServer } from './mediflow-launcher-page.mjs';
import { localVoiceModelsDirectory } from './local-voice-service.mjs';
import { navigateOwnedLocalUiRuntime } from './local-ui-runtime.mjs';
import { createServer as createHttpServer } from 'node:http';

test('the startup page offers the Web and agent channel without a Mac app', async t => {
    const chooser = await createChoiceServer({ root: repoRoot, state: () => ({}), choose() {}, install() {}, stop() {} });
    t.after(() => chooser.close());
    const response = await fetch(chooser.url);
    assert.equal(response.status, 200);
    const page = await response.text();
    assert.deepEqual([...page.matchAll(/data-choice="([^"]+)"/gu)].map(match => match[1]), ['web', 'agenti']);
    assert.doesNotMatch(page, /App per Mac|Xcode/u);
    assert.throws(() => parseArguments(['--scelta', 'mac']));
    assert.equal(selectChoice({ remembered: 'mac', dirty: false }), null);
});

test('voice models default to MediFlow and reuse the previous directory in place', t => {
    const home = mkdtempSync(path.join(tmpdir(), 'mediflow-model-location-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const support = path.join(home, 'Library', 'Application Support');
    const current = path.join(support, 'MediFlow', 'modelli-voce');
    const previous = path.join(support, 'MediFlow GPUI', 'modelli-voce');
    assert.equal(localVoiceModelsDirectory({ HOME: home }), current);
    mkdirSync(previous, { recursive: true });
    writeFileSync(path.join(previous, 'modello-sintetico'), 'synthetic');
    assert.equal(localVoiceModelsDirectory({ HOME: home }), previous);
    assert.equal(readFileSync(path.join(previous, 'modello-sintetico'), 'utf8'), 'synthetic');
    assert.equal(existsSync(current), false);
    assert.equal(localVoiceModelsDirectory({ HOME: home, MEDIFLOW_LOCAL_VOICE_MODELS: current }), current);
});

test('the running launcher shows its exact version in the terminal, the page header and /state', async t => {
    const f = await ordinaryLauncherFixture(t, 'web');
    await f.until(() => f.output().includes('Pronto:'));
    assert.match(f.output(), /^MediFlow 0\.9\.1 · aaaaaaaaa · synthetic$/mu);
    const chooser = f.output().match(/^Avvio: (\S+)$/mu)[1];
    assert.match(await (await fetch(chooser)).text(), /id="version" title="aaaaaaaaaaaa"><span>0\.9\.1<\/span> · <span>aaaaaaaaa<\/span> · <span>synthetic<\/span><\/span>/u);
    const { version } = await (await fetch(new URL('state', chooser))).json();
    assert.deepEqual(version, { label: '0.9.1 · aaaaaaaaa · synthetic', version: '0.9.1', revision: 'aaaaaaaaaaaa', slot: null, branch: 'synthetic', dirty: false });
});

test('IPC navigation rejects a disconnected generation and an already cancelled request', async t => {
    const f = await ordinaryLauncherFixture(t, 'web');
    await f.until(() => f.output().includes('Pronto:'));
    const cancelled = new AbortController(); cancelled.abort();
    await assert.rejects(navigateOwnedLocalUiRuntime(f.child, 'identity', cancelled.signal));
    assert.doesNotMatch(f.output(), /FIXTURE_NAVIGATION/);
    await assert.rejects(navigateOwnedLocalUiRuntime(f.child, 'SYNTHETIC_SENTINEL', AbortSignal.timeout(2000)));
    assert.doesNotMatch(f.output(), /FIXTURE_NAVIGATION/);
});

test('ordinary launcher forwards only closed navigation intents without giving the caller runtime shutdown ownership', async () => {
    const intents = [];
    let stopped = false;
    const page = await createChoiceServer({ root: repoRoot,
        state: () => ({ ready: true, navigationReady: true, url: 'http://127.0.0.1:32123' }),
        choose() {}, install() {}, stop() { stopped = true; },
        navigate(intent) { intents.push(intent); },
    });
    try {
        const endpoint = new URL('navigate', page.url);
        const post = body => fetch(endpoint, { method: 'POST',
            headers: { Origin: endpoint.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: crypto.randomUUID(), expiresAt: Date.now() + 5000, ...body }) });
        assert.equal((await post({ intent: 'history' })).status, 202);
        assert.deepEqual(intents, ['history']);
        for (const body of [{ intent: 'history', patientId: 'SYNTHETIC_SENTINEL' },
            { intent: 'clinical' }, { profile: 'clinical' }, { intent: 'history', stop: true }]) {
            assert.equal((await post(body)).status, 400);
        }
        assert.equal((await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: '{"intent":"search"}' })).status, 403);
        assert.deepEqual(intents, ['history']);
        assert.equal(stopped, false);
        assert.equal((await fetch(new URL('state', page.url))).status, 200);
    } finally { await page.close(); }
});

const cleanIdentity = { checkoutPath: repoRoot, revision: 'abc123456789', worktreeHash: 'clean', sourceFingerprint: 'main@abc123456789:clean' };

test('remembered choice respects explicit choice, choose flag, availability and dirty sources', () => {
    const input = { remembered: 'web', dirty: false };
    assert.equal(selectChoice(input), 'web');
    assert.equal(selectChoice({ ...input, forceChoice: true }), null);
    assert.equal(selectChoice({ ...input, explicit: 'agenti', forceChoice: true }), 'agenti');
    assert.equal(selectChoice({ ...input, dirty: true }), null);
    assert.equal(selectChoice({ ...input, remembered: 'sviluppo', dirty: true }), null);
    assert.throws(() => selectChoice({ ...input, explicit: 'mac' }));
    assert.throws(() => parseArguments(['--scelta', 'untrusted']));
    assert.equal(parseArguments(['--scelta', 'web', '--senza-browser']).choice, 'web');
});

test('production reuses only the verified build for the current clean source', () => {
    const verified = { identity: { revision: 'abc1234567890123456789', sourceFingerprint: cleanIdentity.sourceFingerprint } };
    assert.equal(buildDecision(cleanIdentity, null), 'build');
    assert.equal(buildDecision(cleanIdentity, verified), 'reuse');
    assert.equal(buildDecision(cleanIdentity, { identity: { ...verified.identity, revision: 'other' } }), 'build');
    assert.equal(buildDecision(cleanIdentity, { identity: { ...verified.identity, sourceFingerprint: 'another-branch' } }), 'build');
    assert.equal(buildDecision({ ...cleanIdentity, worktreeHash: 'dirty' }, verified), 'development-only');
    assert.throws(() => buildDecision({ ...cleanIdentity, revision: 'unknown' }, null));
});

test('text fallback offers the same available actions and never silently enables development', async () => {
    assert.equal(needsTextMenu('linux', {}), true);
    assert.equal(needsTextMenu('linux', { WAYLAND_DISPLAY: 'wayland-0' }), false);
    assert.equal(needsTextMenu('darwin', {}, 1), true);
    const output = [], answers = ['invalid', '3'];
    assert.equal(await textualChoice({ dirty: true,
        question: async () => answers.shift(), write: line => output.push(line) }), 'sviluppo');
    assert.ok(output.some(line => line.includes('per sviluppo')));
    assert.equal(await textualChoice({ dirty: false, question: async () => '', write: () => {} }), 'web');
});

test('preferences are atomically replaced with a readable choice', (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-preferences-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, 'preferences.json');
    atomicJson(file, { schemaVersion: 1, choice: 'web' });
    atomicJson(file, { schemaVersion: 1, choice: 'agenti' });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).choice, 'agenti');
});

test('launcher ownership refuses a live owner and recovers only a dead receipt', t => {
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-launcher-owner-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const lock = path.join(root, 'lock');
    const owned = claimLauncher(lock, cleanIdentity);
    assert.throws(() => claimLauncher(lock, cleanIdentity), /già in corso/u);
    assert.equal(JSON.parse(readFileSync(owned.receiptFile, 'utf8')).pid, process.pid);
    releaseLauncher(owned);
    atomicJson(path.join(lock, 'instance.json'), { pid: 2147483647, checkoutPath: repoRoot });
    claimLauncher(lock, cleanIdentity);
    assert.equal(JSON.parse(readFileSync(launcherReceiptFile(lock), 'utf8')).pid, process.pid);
});

test('launcher ownership recovers a recycled PID but preserves an unverifiable live owner', t => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-launcher-recycled-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const lock = path.join(root, 'lock');
    claimLauncher(lock, cleanIdentity);
    let receiptFile = launcherReceiptFile(lock);
    const receipt = JSON.parse(readFileSync(receiptFile));
    assert.equal(typeof receipt.processIdentity, 'string');
    atomicJson(receiptFile, { ...receipt, processIdentity: 'previous-process-generation' });
    atomicJson(path.join(path.dirname(receiptFile), 'owner.json'), { ...receipt, processIdentity: 'previous-process-generation' });
    const owned = claimLauncher(lock, cleanIdentity);
    receiptFile = launcherReceiptFile(lock);
    assert.deepEqual(JSON.parse(readFileSync(receiptFile)), receipt);
    releaseLauncher(owned);
    receiptFile = path.join(lock, 'instance.json');
    atomicJson(receiptFile, { pid: process.pid, checkoutPath: repoRoot });
    assert.throws(() => claimLauncher(lock, cleanIdentity), /già in corso/u);
    assert.deepEqual(JSON.parse(readFileSync(receiptFile)), { pid: process.pid, checkoutPath: repoRoot });
});

test('concurrent launcher acquisition retains a single live writer', async t => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-launcher-contenders-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const lock = path.join(root, 'lock');
    mkdirSync(lock);
    atomicJson(path.join(lock, 'instance.json'), { pid: 2147483647, checkoutPath: repoRoot });
    const children = [];
    t.after(async () => {
        await Promise.all(children.map(async child => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            const closed = once(child, 'close'); child.kill(); await closed;
        }));
    });
    const results = await Promise.all(Array.from({ length: 6 }, async () => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', `
            const {initializeWindowsSystemCommand}=await import(${JSON.stringify(new URL('./windows-system-command.mjs',import.meta.url).href)});
            initializeWindowsSystemCommand();
            const { claimLauncher } = await import(${JSON.stringify(new URL('./mediflow.mjs', import.meta.url).href)});
            const keepAlive = setInterval(() => {}, 1000);
            try { process.send(claimLauncher(${JSON.stringify(lock)}, ${JSON.stringify(cleanIdentity)}, { reuseLive: true })); }
            catch (error) { process.send({ error: error.message }); }
            process.once('disconnect', () => clearInterval(keepAlive));
        `], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
        children.push(child);
        const [result] = await once(child, 'message');
        return { ...result, pid: child.pid };
    }));
    const winners = results.filter(result => result.claimed);
    assert.equal(winners.length, 1, JSON.stringify(results));
    assert.equal(JSON.parse(readFileSync(launcherReceiptFile(lock))).pid, winners[0].pid);
});

// The ordinary launcher binds a fixed PORT some time after the fixture chose it. A port
// picked with listen(0) comes from the OS ephemeral range, where the kernel can hand it
// to any parallel test's listen(0) or outgoing connection before the launcher binds it
// (EADDRINUSE seen on ubuntu web-core, 2 Nov 2026). Ephemeral ranges start at 32768
// (Linux) and 49152 (macOS, Windows), so a port below 32768 is never auto-assigned.
const NON_EPHEMERAL_PORTS = { first: 20000, last: 32767 };
async function reservedNonEphemeralPort() {
    for (let attempt = 0; attempt < 64; attempt++) {
        const port = NON_EPHEMERAL_PORTS.first + crypto.randomInt(NON_EPHEMERAL_PORTS.last - NON_EPHEMERAL_PORTS.first + 1);
        const probe = createHttpServer();
        const free = await new Promise(resolve => { probe.once('error', () => resolve(false)); probe.listen(port, '127.0.0.1', () => resolve(true)); });
        if (free) { await new Promise(resolve => probe.close(resolve)); return port; }
    }
    throw new Error('No free non-ephemeral loopback port for the launcher fixture.');
}

test('launcher fixture ports stay outside every OS ephemeral range', async () => {
    const ports = await Promise.all(Array.from({ length: 16 }, () => reservedNonEphemeralPort()));
    for (const port of ports) assert.ok(port >= 1024 && port < 32768, String(port));
});

async function fakeRuntime(t, fingerprint = cleanIdentity.sourceFingerprint) {
    const server = http.createServer((_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ revision: cleanIdentity.revision, sourceFingerprint: fingerprint, fingerprint }));
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    return `http://127.0.0.1:${server.address().port}`;
}

test('choice page serves locally, rejects cross-origin actions and redirects only after verified readiness', async (t) => {
    const target = await fakeRuntime(t);
    const state = { ready: false, busy: false, message: 'Scegli', url: null };
    const chosen = [];
    const page = await createChoiceServer({ root: repoRoot, state: () => state,
        choose: (...args) => chosen.push(args), install: () => {}, stop: async () => {} });
    t.after(page.close);
    const response = await fetch(page.url);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Nel browser/u);
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/u);
    const post = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json', Origin: new URL(page.url).origin }, body: JSON.stringify(body) });
    assert.equal((await fetch(new URL('choose', page.url), { ...post({ choice: 'web' }), headers: { 'Content-Type': 'application/json', Origin: 'https://foreign.invalid' } })).status, 403);
    assert.equal((await fetch(new URL('/state', page.url))).status, 404);
    assert.equal((await fetch(new URL('go', page.url), { redirect: 'manual' })).status, 409);
    assert.equal((await fetch(new URL('choose', page.url), post({ choice: 'web', remember: true }))).status, 202);
    assert.deepEqual(chosen, [['web', true]]);
    const ready = await waitForInstanceAndOpen(target, cleanIdentity.sourceFingerprint, { open: () => 0 });
    assert.equal(ready.ok, true);
    const initial = await fetch(new URL('state', page.url));
    const revision = initial.headers.get('X-Launcher-Revision');
    assert.equal((await initial.json()).ready, false);
    assert.ok(revision);
    const change = fetch(new URL('state?after=' + revision, page.url));
    Object.assign(state, { ready: true, url: target });
    page.notify();
    const next = await change;
    assert.notEqual(next.headers.get('X-Launcher-Revision'), revision);
    assert.equal((await next.json()).ready, true);
    const redirect = await fetch(new URL('go', page.url), { redirect: 'manual' });
    assert.equal(redirect.status, 303);
    assert.equal(redirect.headers.get('location'), target);
});

test('same-folder receipt reuses an exact running instance and refuses changed sources', async (t) => {
    const target = await fakeRuntime(t);
    let active = target;
    const page = await createChoiceServer({ root: repoRoot, state: () => ({ ready: true, url: active }),
        choose: () => {}, install: () => {}, stop: async () => {} });
    t.after(page.close);
    const receipt = { pid: process.pid, checkoutPath: repoRoot, choiceUrl: page.url };
    assert.equal((await findExistingInstance(receipt, cleanIdentity)).url, target);
    active = await fakeRuntime(t, 'different-synthetic-build');
    await assert.rejects(findExistingInstance(receipt, cleanIdentity), /non corrisponde/u);
    active = target;
    assert.deepEqual(await findExistingInstance(receipt, cleanIdentity), { url: target, choiceUrl: page.url });
    assert.equal(await findExistingInstance({ ...receipt, checkoutPath: '/another/folder' }, cleanIdentity), null);
    await assert.rejects(findExistingInstance(receipt, { ...cleanIdentity, sourceFingerprint: 'changed' }), /non corrisponde/u);
    await assert.rejects(requireFreePort(Number(new URL(target).port)), /non è disponibile/u);
    assert.equal((await probeRunningInstance(target, cleanIdentity.sourceFingerprint)).ok, true);
});

test('shutdown confirms its owned runtime tree and waits for the original exit', async () => {
    const {initializeWindowsSystemCommand}=await import('./windows-system-command.mjs');
    initializeWindowsSystemCommand();
    const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => process.exit(0)); process.on('message', m => { if(m.type === 'mediflow-launcher-stop') process.exit(0); }); process.send('ready');"],
        { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: process.platform !== 'win32' });
    await once(child, 'message');
    await stopOwnedChild(child, 3000, { allowIpcStop: true });
    if(process.platform === 'win32') assert.notEqual(child.exitCode,null,'Forced Windows stop must observe the original exit');
    else assert.equal(child.exitCode, 0);
});

test('POSIX stop observes the original exit without polling its live group', t => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict'; import {EventEmitter} from 'node:events';
        import {stopOwnedChild} from ${JSON.stringify(new URL('./mediflow.mjs', import.meta.url).href)};
        Object.defineProperty(process,'platform',{value:'linux'});
        const child=new EventEmitter(), calls=[];
        Object.assign(child,{pid:424246,exitCode:null,signalCode:null});
        let stopping=false, forbiddenProbes=0, terminalTimer;
        process.kill=(pid,signal)=>{
            assert.equal(pid,-child.pid); calls.push({signal,terminal:child.exitCode !== null});
            if(signal === 0) {
                if(child.exitCode !== null) throw Object.assign(new Error('final group absent'),{code:'ESRCH'});
                if(stopping) { forbiddenProbes++; throw Object.assign(new Error('SENTINEL_PERIODIC_PROBE_EPERM'),{code:'EPERM'}); }
                return true;
            }
            assert.equal(signal,'SIGTERM'); stopping=true;
            terminalTimer=setTimeout(()=>{child.exitCode=0;child.emit('exit',0);},40);
            return true;
        };
        try {
            await stopOwnedChild(child,200);
            assert.equal(forbiddenProbes,0);
            assert.deepEqual(calls.map(call=>call.signal),[0,'SIGTERM',0]);
            assert.equal(calls.at(-1).terminal,true);
            assert.equal(child.listenerCount('exit'),0);
            const count=calls.length;
            await new Promise(resolve=>setTimeout(resolve,210));
            assert.equal(calls.length,count,'A late callback touched the retired group');
            console.log(JSON.stringify({simulated:true,calls,forbiddenProbes,lateCalls:false}));
        } finally { clearTimeout(terminalTimer); }
    `], {encoding:'utf8',timeout:2000});
    assert.equal(result.status,0,result.stdout+result.stderr);
    t.diagnostic(result.stdout.trim());
});

test('POSIX necessary probe errors remain final and dispose pending callbacks', t => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict'; import {EventEmitter} from 'node:events';
        import {stopOwnedChild} from ${JSON.stringify(new URL('./mediflow.mjs', import.meta.url).href)};
        Object.defineProperty(process,'platform',{value:'linux'});
        const later=setTimeout,clearLater=clearTimeout,immediate=setImmediate,clearNow=clearImmediate;
        const timers=new Set(),immediates=new Set();
        globalThis.setTimeout=(fn,ms,...args)=>{const handle=later((...values)=>{timers.delete(handle);fn(...values);},ms,...args);timers.add(handle);return handle;};
        globalThis.clearTimeout=handle=>{timers.delete(handle);clearLater(handle);};
        globalThis.setImmediate=(fn,...args)=>{const handle=immediate((...values)=>{immediates.delete(handle);fn(...values);},...args);immediates.add(handle);return handle;};
        globalThis.clearImmediate=handle=>{immediates.delete(handle);clearNow(handle);};
        for(const scenario of ['terminal-present','terminal-EPERM','terminal-EIO','exit-present','exit-EPERM','exit-EIO','pre-term-EPERM','pre-kill-EPERM']) {
            const child=new EventEmitter(),calls=[];
            Object.assign(child,{pid:424247,exitCode:scenario.startsWith('terminal-') ? 0 : null,signalCode:null});
            let stopping=false, failures=0;
            process.kill=(pid,signal)=>{
                assert.equal(pid,-child.pid);calls.push({signal,terminal:child.exitCode !== null});
                if(signal === 0) {
                    const failing=scenario.startsWith('terminal-') || (scenario.startsWith('exit-') && child.exitCode !== null)
                        || scenario === 'pre-term-EPERM' || (scenario === 'pre-kill-EPERM' && stopping);
                    if(failing && !scenario.endsWith('present')) {
                        failures++; throw Object.assign(new Error('necessary '+scenario),{code:scenario.endsWith('EIO') ? 'EIO' : 'EPERM'});
                    }
                    return true;
                }
                assert.equal(signal,'SIGTERM');stopping=true;
                if(scenario.startsWith('exit-')) queueMicrotask(()=>{child.exitCode=0;child.emit('exit',0);});
                return true;
            };
            await assert.rejects(stopOwnedChild(child,80),error=>error.code === 'MEDIFLOW_OWNED_STOP_UNCONFIRMED'
                && (scenario.endsWith('present') ? /Continuità/u.test(error.cause.message) : error.cause.code === (scenario.endsWith('EIO') ? 'EIO' : 'EPERM')));
            assert.equal(failures,scenario.endsWith('present') ? 0 : 1,'A necessary error was retried');
            assert.deepEqual(calls.filter(call=>call.signal !== 0).map(call=>call.signal),scenario.startsWith('exit-') || scenario === 'pre-kill-EPERM' ? ['SIGTERM'] : []);
            assert.ok(calls.filter(call=>call.signal !== 0).every(call=>!call.terminal));
            assert.equal(timers.size,0);assert.equal(immediates.size,0);assert.equal(child.listenerCount('exit'),0);
            const count=calls.length;child.exitCode=0;child.emit('exit',0);
            await new Promise(resolve=>later(resolve,90));
            assert.equal(calls.length,count,'A late callback retried the uncertain group');
            console.log(JSON.stringify({simulated:true,scenario,calls,failures,timers:timers.size,immediates:immediates.size,lateCalls:false}));
        }
    `], {encoding:'utf8',timeout:3000});
    assert.equal(result.status,0,result.stdout+result.stderr);
    t.diagnostic(result.stdout.trim());
});

test('POSIX absent group still requires the original exit before its deadline', t => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict'; import {EventEmitter} from 'node:events';
        import {stopOwnedChild} from ${JSON.stringify(new URL('./mediflow.mjs', import.meta.url).href)};
        Object.defineProperty(process,'platform',{value:'linux'});
        for(const deliverExit of [true,false]) {
            const child=new EventEmitter(),calls=[];
            Object.assign(child,{pid:424248,exitCode:null,signalCode:null});
            process.kill=(pid,signal)=>{assert.equal(pid,-child.pid);assert.equal(signal,0);calls.push(signal);throw Object.assign(new Error('owned group absent'),{code:'ESRCH'});};
            let settled=false;
            const pending=stopOwnedChild(child,60).finally(()=>{settled=true;});
            const outcome=pending.then(()=>null,error=>error);
            await new Promise(resolve=>setTimeout(resolve,15));
            assert.equal(settled,false,'ESRCH alone completed the stop');assert.deepEqual(calls,[0]);
            if(deliverExit) {child.exitCode=0;child.emit('exit',0);assert.equal(await outcome,null);}
            else {const error=await outcome;assert.equal(error.code,'MEDIFLOW_OWNED_STOP_UNCONFIRMED');assert.match(error.cause.message,/Exit.*non osservato/u);}
            assert.equal(child.listenerCount('exit'),0);
            const count=calls.length;child.exitCode=0;child.emit('exit',0);
            await new Promise(resolve=>setTimeout(resolve,70));assert.equal(calls.length,count);
            console.log(JSON.stringify({simulated:true,deliverExit,calls,settled,lateCalls:false}));
        }
    `], {encoding:'utf8',timeout:2000});
    assert.equal(result.status,0,result.stdout+result.stderr);
    t.diagnostic(result.stdout.trim());
});

function windowsBootstrapFixture(sourceRoot = repoRoot) {
    const resolver = pathToFileURL(path.join(sourceRoot, 'scripts/windows-system-command.mjs')).href;
    const binding = pathToFileURL(path.join(sourceRoot, 'scripts/windows-launcher-bootstrap/index.mjs')).href;
    return `
        import fsBootstrap from 'node:fs';
        import {registerHooks as bootstrapHooks} from 'node:module';
        const bootstrapHost = process.platform;
        const fixtureNativeTicks = bootstrapHost === 'win32'
            ? (await import(${JSON.stringify(binding)}+'?fixture-native')).loadSystemDirectoryBinding().getProcessCreationTimeTicks
            : pid => String(638000000000000000n+BigInt(pid));
        globalThis[Symbol.for('mediflow.fixture.native-ticks')] = fixtureNativeTicks;
        const fixtureSystemDirectory = 'C:' + String.fromCharCode(92) + 'MediFlow OS' + String.fromCharCode(92) + 'System32';
        const fixtureTaskkill = fixtureSystemDirectory + String.fromCharCode(92) + 'taskkill.exe';
        const bootstrapStat = fsBootstrap.lstatSync, bootstrapRealpath = fsBootstrap.realpathSync.native;
        fsBootstrap.lstatSync = (file,...rest) => file === fixtureSystemDirectory || file === fixtureTaskkill
            ? {isFile:()=>file === fixtureTaskkill,isDirectory:()=>file === fixtureSystemDirectory,isSymbolicLink:()=>false}
            : bootstrapStat(file,...rest);
        fsBootstrap.realpathSync.native = (file,...rest) => file === fixtureSystemDirectory || file === fixtureTaskkill ? file : bootstrapRealpath(file,...rest);
        bootstrapHooks({load(url,context,next) {
            if(url === ${JSON.stringify(binding)}) return {format:'module',shortCircuit:true,
                source:'export const loadSystemDirectoryBinding = () => ({getSystemDirectory:()=>'+JSON.stringify(fixtureSystemDirectory)+',getProcessCreationTimeTicks:globalThis[Symbol.for("mediflow.fixture.native-ticks")]});'};
            return next(url,context);
        }});
        Object.defineProperty(process,'platform',{value:'win32',configurable:true});
        const {initializeWindowsSystemCommand: fixtureBootstrap} = await import(${JSON.stringify(resolver)});
        fixtureBootstrap();
        Object.defineProperty(process,'platform',{value:bootstrapHost,configurable:true});
    `;
}

test('Windows unattributed system stop cannot use a cwd or PATH impostor to release ownership', t => {
    const directory=realpathSync(mkdtempSync(path.join(tmpdir(),'mf-taskkill-shadow-~')));
    t.after(()=>rmSync(directory,{recursive:true,force:true}));
    const result=spawnSync(process.execPath,['--input-type=module','-e',`
        ${windowsBootstrapFixture()}
        import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import cp from 'node:child_process';
        import {EventEmitter} from 'node:events';import {registerHooks,syncBuiltinESMExports} from 'node:module';
        const {claimLauncher,releaseLauncher}=await import(${JSON.stringify(new URL('./mediflow.mjs',import.meta.url).href)});
        const coldLauncher=${JSON.stringify(new URL('./mediflow.mjs',import.meta.url).href)}+'?fixture-uninitialized-stop';
        registerHooks({resolve(specifier,context,next){
            if(context.parentURL===coldLauncher&&specifier==='./windows-system-command.mjs')return next(specifier+'?fixture-uninitialized-stop',context);
            return next(specifier,context);
        }});
        const {stopOwnedChild}=await import(coldLauncher);
        const root=${JSON.stringify(directory)},shadow=path.join(root,'shadow'),marker=path.join(root,'impostor-invoked');fs.mkdirSync(shadow);
        const program=path.join(shadow,'taskkill');
        fs.writeFileSync(program,'import fs from "node:fs";fs.writeFileSync('+JSON.stringify(marker)+',"only leader");');
        const native=cp.spawnSync,host=process.platform,originalPath=process.env.PATH;
        const lock=path.join(root,'lock'),identity={checkoutPath:root+path.sep};
        const owner=claimLauncher(lock,identity);assert.equal(owner.claimed,true);
        const child=Object.assign(new EventEmitter(),{pid:424251,exitCode:null,signalCode:null,connected:true,send(){assert.fail('stop IPC');}});
        let descendantAlive=true,resolutions=0,failure,successor;
        const commands=[];
        cp.spawnSync=(command,args)=>{
            commands.push(command);
            if(command==='taskkill'||command==='taskkill.exe'){
                const chosen=fs.existsSync(path.join(process.cwd(),'taskkill'))?path.join(process.cwd(),'taskkill'):path.join(shadow,'taskkill');
                assert.equal(chosen,program,'The Windows lookup model escaped the owned shadow');
                const result=native(process.execPath,['--input-type=module','--eval',fs.readFileSync(chosen,'utf8')],{encoding:'utf8',timeout:1000});
                assert.equal(result.status,0,result.stderr);
                child.exitCode=0;child.emit('exit',0);return {status:0};
            }
            throw Object.assign(new Error('UNATTRIBUTED_SYSTEM_COMMAND_DENIED'),{code:'EACCES'});
        };
        process.report.getReport=()=>({sharedObjects:[]});syncBuiltinESMExports();
        process.chdir(shadow);process.env.PATH=shadow+path.delimiter+originalPath;
        process.env.SystemRoot=String.raw\`C:\Users\synthetic\Windows\`;process.env.WINDIR=process.env.SystemRoot;
        Object.defineProperty(process,'platform',{value:'win32',configurable:true});
        try {
            try {await stopOwnedChild(child,80);resolutions++;await stopOwnedChild(child,80);resolutions++;}
            catch(error){failure={code:error.code,cause:error.cause?.message};}
            await assert.rejects(stopOwnedChild(child,80),error=>error.code==='MEDIFLOW_OWNED_STOP_UNCONFIRMED');
        } finally {Object.defineProperty(process,'platform',{value:host,configurable:true});cp.spawnSync=native;syncBuiltinESMExports();}
        try {
            if(resolutions)releaseLauncher(owner);
            successor=claimLauncher(lock,identity,{reuseLive:true});
            const observed={node:process.version,execPath:process.execPath,uv:process.versions.uv,actualOS:host,simulatedWindows:true,
                simulatedDependencies:['binding system directory','OS command filesystem','isolated uninitialized stop resolver'],
                processIdentity:host==='win32'?'native creation ticks':'host identity',
                realCounterfeitProgram:fs.existsSync(marker),realProductChild:false,exitOfLeaderSimulated:child.exitCode!==null,
                descendantAlive,resolutions,commands,failure,ownerHeld:!successor.claimed,newClaimDenied:!successor.claimed,
                ownerGeneration:owner.generation,lateSignals:false};
            console.log(JSON.stringify(observed));
            assert.equal(fs.existsSync(marker),false,'cwd/PATH impostor was invoked as an OS tree-stop receipt');
            assert.equal(successor.claimed,false,'An unattributed command released the owned generation');
            assert.equal(resolutions,0,'A leader-only stop contaminated the same-handle receipt');
            assert.equal(failure?.code,'MEDIFLOW_OWNED_STOP_UNCONFIRMED');
            assert.equal(failure?.cause,'Windows system command bootstrap not completed.');
            assert.deepEqual(commands,[],'Unattributed system command must not execute or fall back');
            assert.equal(child.listenerCount('exit'),0);
            await new Promise(resolve=>setTimeout(resolve,100));assert.deepEqual(commands,[]);
        } finally {if(successor?.claimed)releaseLauncher(successor);else releaseLauncher(owner);}
    `],{encoding:'utf8',timeout:3000});
    assert.equal(result.status,0,result.stdout+result.stderr);t.diagnostic(result.stdout.trim());
});

test('Windows native bootstrap selects the OS command despite hostile cwd PATH and root variables', t => {
    const directory=realpathSync(mkdtempSync(path.join(tmpdir(),'mf-native-command-~')));
    t.after(()=>rmSync(directory,{recursive:true,force:true}));
    const result=spawnSync(process.execPath,['--input-type=module','-e',`
        ${windowsBootstrapFixture()}
        import assert from 'node:assert/strict';import fs from 'node:fs';import cp from 'node:child_process';
        import {EventEmitter} from 'node:events';import {syncBuiltinESMExports} from 'node:module';
        const {stopOwnedChild,claimLauncher,releaseLauncher}=await import(${JSON.stringify(new URL('./mediflow.mjs',import.meta.url).href)});
        const root=${JSON.stringify(directory)},lock=root+'/lock',initialCwd=process.cwd(),nativeSpawn=cp.spawnSync;
        const saved=Object.fromEntries(['SystemRoot','WINDIR','Path','PATH'].map(key=>[key,process.env[key]]));process.chdir(root);
        fs.writeFileSync(root+'/taskkill.exe','synthetic counterfeit, must never execute');
        process.env.SystemRoot='C:'+String.fromCharCode(92)+'Users'+String.fromCharCode(92)+'Windows';
        process.env.WINDIR=process.env.SystemRoot;process.env.Path=root;process.env.PATH=root;
        process.report.getReport=()=>assert.fail('Diagnostic report used');
        const identity={checkoutPath:root+'/'},owner=claimLauncher(lock,identity);assert.equal(owner.claimed,true);
        const child=Object.assign(new EventEmitter(),{pid:424252,exitCode:null,signalCode:null,send(){assert.fail('Stop IPC');}});
        const commands=[];let descendantAlive=true;
        cp.spawnSync=(command,args)=>{
            commands.push(command);assert.equal(command,fixtureTaskkill,'Untrusted command selected');
            assert.deepEqual(args,['/pid','424252','/T','/F']);
            descendantAlive=false;child.exitCode=1;child.emit('exit',1);return {status:0};
        };syncBuiltinESMExports();
        const host=process.platform;Object.defineProperty(process,'platform',{value:'win32',configurable:true});
        try {await stopOwnedChild(child,80);await stopOwnedChild(child,80);}
        finally {Object.defineProperty(process,'platform',{value:host,configurable:true});cp.spawnSync=nativeSpawn;syncBuiltinESMExports();process.chdir(initialCwd);for(const [key,value] of Object.entries(saved))if(value===undefined)delete process.env[key];else process.env[key]=value;}
        let successor,released=false;try {
            releaseLauncher(owner);released=true;successor=claimLauncher(lock,identity);assert.equal(successor.claimed,true);
            assert.equal(descendantAlive,false);assert.deepEqual(commands,[fixtureTaskkill]);assert.equal(child.listenerCount('exit'),0);
            await new Promise(resolve=>setTimeout(resolve,100));assert.equal(commands.length,1);
            console.log(JSON.stringify({actualOS:host,simulatedWindows:true,nativeBindingSimulated:true,commands,descendantAlive,newClaim:true,lateActions:false}));
        }finally{if(successor?.claimed)releaseLauncher(successor);else if(!released)releaseLauncher(owner);}
    `],{encoding:'utf8',timeout:3000});
    assert.equal(result.status,0,result.stdout+result.stderr);t.diagnostic(result.stdout.trim());
});

test('Windows missing bootstrap fails before launcher state or owner publication', t => {
    const result=spawnSync(process.execPath,['--input-type=module','-e',`
        import assert from 'node:assert/strict';import {registerHooks} from 'node:module';
        registerHooks({load(url,context,next){
            if(url===${JSON.stringify(new URL('./windows-launcher-bootstrap/index.mjs',import.meta.url).href)})return {format:'module',shortCircuit:true,source:'export const loadSystemDirectoryBinding=()=>{throw new Error("BINDING_MISSING");};'};
            if(url===${JSON.stringify(new URL('./launcher-state.mjs',import.meta.url).href)})return {format:'module',shortCircuit:true,source:'export const localUiArchiveLock=()=>{throw new Error("OWNER_STATE_REACHED");}; export const prepareLauncherState=()=>{throw new Error("OWNER_STATE_REACHED");};'};
            return next(url,context);
        }});
        const {main}=await import(${JSON.stringify(new URL('./mediflow.mjs',import.meta.url).href)});
        Object.defineProperty(process,'platform',{value:'win32'});
        await assert.rejects(main(['--scelta','web','--senza-browser']),error=>error.code==='MEDIFLOW_OWNED_STOP_UNCONFIRMED'&&error.cause.message==='BINDING_MISSING');
        console.log(JSON.stringify({simulatedWindows:true,bootstrapMissing:true,ownerStateReached:false}));
    `],{encoding:'utf8',timeout:3000});
    assert.equal(result.status,0,result.stdout+result.stderr);t.diagnostic(result.stdout.trim());
});

test('Windows terminal entry requires a confirmed stop on the same original handle', t => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        ${windowsBootstrapFixture()}
        import assert from 'node:assert/strict'; import cp from 'node:child_process';
        import {EventEmitter} from 'node:events'; import {syncBuiltinESMExports} from 'node:module';
        const {stopOwnedChild} = await import(${JSON.stringify(new URL('./mediflow.mjs', import.meta.url).href)});
        Object.defineProperty(process,'platform',{value:'win32'});
        let child, calls=0, frames=0, fail=false;
        cp.spawnSync=(command,args)=>{assert.equal(command,fixtureTaskkill);assert.deepEqual(args,['/pid','424249','/T','/F']);calls++;
            if(fail) return {status:1};queueMicrotask(()=>{child.exitCode=0;child.emit('exit',0);});return {status:0};};
        syncBuiltinESMExports();
        const make=(exitCode=null,signalCode=null)=>Object.assign(new EventEmitter(),{pid:424249,exitCode,signalCode,connected:true,send(){frames++;throw new Error('Terminal IPC denied');}});
        for(const [code,signal] of [[0,null],[null,'SIGTERM']]) {
            child=make(code,signal);
            await assert.rejects(stopOwnedChild(child,30),error=>error.code === 'MEDIFLOW_OWNED_STOP_UNCONFIRMED');
            assert.equal(child.listenerCount('exit'),0);
        }
        assert.equal(calls,0);assert.equal(frames,0);
        // A confirmed stop checks its deadline right after taskkill returns. Keep this
        // success path far above a shared runner's scheduling pause: with 30 ms a single
        // stall expired the confirmed stop (macOS CI, 2 Nov 2026).
        const confirmedGraceMs=1000;
        child=make();await stopOwnedChild(child,confirmedGraceMs);await stopOwnedChild(child,confirmedGraceMs);
        assert.equal(calls,1,'A confirmed stop was not retained on its original handle');
        await assert.rejects(stopOwnedChild(make(0),30),error=>error.code === 'MEDIFLOW_OWNED_STOP_UNCONFIRMED');
        assert.equal(calls,1,'A distinct handle sharing the PID inherited stop authority');
        fail=true;child=make();await assert.rejects(stopOwnedChild(child,30));
        child.exitCode=0;child.emit('exit',0);
        await assert.rejects(stopOwnedChild(child,30),error=>error.code === 'MEDIFLOW_OWNED_STOP_UNCONFIRMED');
        assert.equal(calls,2);assert.equal(frames,0);
        await new Promise(resolve=>setTimeout(resolve,confirmedGraceMs+100));assert.equal(calls,2);
        console.log(JSON.stringify({simulatedWindows:true,calls,frames,sameHandleOnly:true,failedStopNotRetained:true,lateCalls:false}));
    `], {encoding:'utf8',timeout:6000});
    assert.equal(result.status,0,result.stdout+result.stderr);
    t.diagnostic(result.stdout.trim());
});

test('Windows unconfirmed terminal child retains the original launcher claim', t => {
    const directory=realpathSync(mkdtempSync(path.join(tmpdir(),'mf-win-terminal-~')));
    t.after(()=>rmSync(directory,{recursive:true,force:true}));
    const result=spawnSync(process.execPath,['--input-type=module','-e',`
        ${windowsBootstrapFixture()}
        import assert from 'node:assert/strict'; import {spawn} from 'node:child_process';import {once} from 'node:events';import crypto from 'node:crypto';
        const {stopOwnedChild,claimLauncher,releaseLauncher}=await import(${JSON.stringify(new URL('./mediflow.mjs',import.meta.url).href)});
        const host=process.platform,lock=${JSON.stringify(path.join(directory,'lock'))},checkoutPath=${JSON.stringify(directory + path.sep)};
        const owner=claimLauncher(lock,{checkoutPath});assert.equal(owner.claimed,true);let ownerReleased=false;
        const child=spawn(process.execPath,['-e',"process.once('message',()=>process.exit(0));process.send('ready');"],{detached:host!=='win32',stdio:['ignore','ignore','pipe','ipc']});
        const generation=crypto.randomUUID(),exit=once(child,'exit'),stderrClose=once(child.stderr,'close');child.stderr.resume();
        try {
            await once(child,'message');child.send('fixture-exit');await Promise.all([exit,stderrClose]);
            assert.throws(()=>process.kill(host==='win32'?child.pid:-child.pid,0),{code:'ESRCH'});
            let resolved=false,error;
            Object.defineProperty(process,'platform',{value:'win32',configurable:true});
            try {
                try {await stopOwnedChild(child,40);resolved=true;releaseLauncher(owner);ownerReleased=true;} catch(value){error=value;}
                assert.equal(error?.cause?.message,'Albero del processo già terminale non verificato.');
                await assert.rejects(stopOwnedChild(child,40),value=>value.code==='MEDIFLOW_OWNED_STOP_UNCONFIRMED'
                    && value.cause?.message==='Albero del processo già terminale non verificato.');
            }
            finally {Object.defineProperty(process,'platform',{value:host,configurable:true});}
            const next=claimLauncher(lock,{checkoutPath},{reuseLive:true});
            try {assert.equal(next.claimed,false,'A terminal leader without a tree receipt released its owner');assert.equal(next.receipt.pid,process.pid);}
            finally {if(next.claimed)releaseLauncher(next);}
            assert.equal(resolved,false);assert.equal(error.code,'MEDIFLOW_OWNED_STOP_UNCONFIRMED');
            console.log(JSON.stringify({simulatedWindows:true,actualOS:host,simulatedDependencies:['binding system directory','OS command filesystem'],processIdentity:host==='win32'?'native creation ticks':'host identity',launcher:process.pid,pid:child.pid,generation,pgid:host==='win32'?null:child.pid,exitCode:child.exitCode,stderrClosed:true,groupAbsent:host!=='win32',ownerHeld:true,newClaimDenied:true}));
        } finally {
            Object.defineProperty(process,'platform',{value:host,configurable:true});
            if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
            await Promise.all([exit,stderrClose]);if(!ownerReleased)releaseLauncher(owner);
        }
    `],{encoding:'utf8',timeout:4000});
    assert.equal(result.status,0,result.stdout+result.stderr);
    t.diagnostic(result.stdout.trim());
});

test('Windows tree stop requires OS success and original exit even after IPC admission', t => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        ${windowsBootstrapFixture()}
        import assert from 'node:assert/strict'; import cp from 'node:child_process';
        import {EventEmitter} from 'node:events'; import {syncBuiltinESMExports} from 'node:module';
        const {stopOwnedChild} = await import(${JSON.stringify(new URL('./mediflow.mjs',import.meta.url).href)});
        Object.defineProperty(process,'platform',{value:'win32'});
        let child, calls, frames, descendantAlive, outcome;
        const exit=()=>{child.exitCode=0;child.emit('exit',0);};
        cp.spawnSync=(command,args,options)=>{
            calls++;assert.equal(command,fixtureTaskkill);assert.deepEqual(args,['/pid','424250','/T','/F']);
            assert.deepEqual({stdio:options.stdio,windowsHide:options.windowsHide},{stdio:'ignore',windowsHide:true});
            assert.ok(options.timeout>0&&options.timeout<=40);
            if(outcome.endsWith('-sync'))exit();
            else if(outcome==='terminal-without-event')child.exitCode=0;
            else if(outcome!=='no-exit')queueMicrotask(exit);
            if(outcome==='over-budget-sync')Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,45);
            if(outcome.startsWith('error'))return {status:null,error:Object.assign(new Error('sentinel command denied'),{code:'EPERM'})};
            if(outcome.startsWith('timeout'))return {status:null,error:Object.assign(new Error('sentinel command timeout'),{code:'ETIMEDOUT'})};
            if(outcome.startsWith('status'))return {status:1};
            descendantAlive=false;return {status:0};
        };syncBuiltinESMExports();
        for(outcome of ['status-sync','status-async','error-sync','timeout-sync','no-exit','terminal-without-event','over-budget-sync','success-sync','success-async','terminal-before-command']){
            calls=0;frames=[];descendantAlive=true;child=Object.assign(new EventEmitter(),{pid:424250,exitCode:null,signalCode:null,connected:true,
                send(frame,done){frames.push(frame);done();queueMicrotask(exit);}});
            if(outcome==='terminal-before-command'){
                const once=child.once;child.once=function(...args){const result=once.apply(this,args);this.exitCode=0;return result;};
            }
            const pending=stopOwnedChild(child,40,{allowIpcStop:true});
            if(outcome.startsWith('success')){await pending;assert.equal(descendantAlive,false);await stopOwnedChild(child,40);}
            else {
                await assert.rejects(pending,error=>error.code==='MEDIFLOW_OWNED_STOP_UNCONFIRMED',outcome+' accepted leader-only proof');
                if(child.exitCode===null)exit();
                await assert.rejects(stopOwnedChild(child,40),error=>error.code==='MEDIFLOW_OWNED_STOP_UNCONFIRMED',outcome+' contaminated the handle receipt');
            }
            assert.deepEqual(frames,[],outcome+' sent IPC instead of stopping the tree');
            assert.equal(calls,outcome==='terminal-before-command'?0:1,outcome);
            assert.equal(child.listenerCount('exit'),0);
            const before=calls;child.emit('exit',0);await new Promise(resolve=>setTimeout(resolve,45));assert.equal(calls,before);
            const distinct=Object.assign(new EventEmitter(),{pid:child.pid,exitCode:0,signalCode:null,connected:true,send(){assert.fail('reused PID IPC');}});
            await assert.rejects(stopOwnedChild(distinct,40),error=>error.code==='MEDIFLOW_OWNED_STOP_UNCONFIRMED');
            console.log(JSON.stringify({simulatedWindows:true,outcome,calls,frames,descendantAlive,originalExit:child.exitCode,lateActions:false}));
        }
    `],{encoding:'utf8',timeout:3000});
    assert.equal(result.status,0,result.stdout+result.stderr);t.diagnostic(result.stdout.trim());
});

test('owned shutdown requires an observed exit and rejects failed OS termination', () => {
    const result = spawnSync(process.execPath, ['--input-type=module','-e', `
        ${windowsBootstrapFixture()}
        import assert from 'node:assert/strict'; import cp from 'node:child_process';
        import { EventEmitter } from 'node:events'; import { syncBuiltinESMExports } from 'node:module';
        const { stopOwnedChild } = await import(${JSON.stringify(new URL('./mediflow.mjs', import.meta.url).href)});
        let child, outcome, calls, frames, groupAlive;
        const terminate = () => {
            calls++;
            if (outcome === 'error') throw Object.assign(new Error('synthetic EPERM'),{code:'EPERM'});
            if (outcome === 'status') return {status:1};
            if (outcome === 'exit') setTimeout(()=>{groupAlive=false;child.exitCode=0;child.emit('exit',0);},2);
            return {status:0};
        };
        cp.spawnSync = (command,args,options) => {
            assert.equal(command,fixtureTaskkill); assert.deepEqual(args,['/pid','424242','/T','/F']);
            assert.ok(options.timeout > 0 && options.timeout <= 25);
            try { return terminate(); } catch(error) {return {status:null,error};}
        };
        process.kill = (pid,signal) => {
            assert.equal(pid,-424242);
            if (signal === 0) { if(groupAlive) return true; throw Object.assign(new Error('synthetic absent group'),{code:'ESRCH'}); }
            assert.ok(['SIGTERM','SIGKILL'].includes(signal));
            const result = terminate();
            if(result.status !== 0) throw Object.assign(new Error('synthetic EPERM'),{code:'EPERM'});
            return true;
        };
        syncBuiltinESMExports();
        for (const platform of ['win32','linux']) for (outcome of ['error','status','no-exit','exit']) {
            for (const allowIpcStop of platform === 'win32' ? [false,true] : [false]) {
                if (outcome.startsWith('ipc-') && !allowIpcStop) continue;
                Object.defineProperty(process,'platform',{value:platform,configurable:true});
                calls=0;frames=[];groupAlive=true;child=new EventEmitter();
                Object.assign(child,{pid:424242,connected:true,exitCode:null,signalCode:null,
                    send(frame,done){frames.push(frame);done(outcome === 'ipc-error' ? Object.assign(new Error('synthetic IPC EPERM'),{code:'EPERM'}) : null);if(outcome === 'ipc-exit') queueMicrotask(()=>{child.exitCode=0;child.emit('exit',0);});}});
                const pending=stopOwnedChild(child,25,{allowIpcStop});
                if (outcome === 'exit' || outcome === 'ipc-exit') await pending;
                else await assert.rejects(pending,error=>error.code === 'MEDIFLOW_OWNED_STOP_UNCONFIRMED'
                    && (outcome === 'no-exit' ? /Exit.*non osservato/u.test(error.cause?.message)
                        : outcome === 'status' && platform === 'win32' ? /taskkill: 1/u.test(error.cause?.message) : error.cause?.code === 'EPERM'));
                assert.equal(child.listenerCount('exit'),0);
                assert.deepEqual(frames,[]);
                const count=calls;child.emit('exit',0);
                await new Promise(resolve=>setTimeout(resolve,30));assert.equal(calls,count);
                console.log(JSON.stringify({platform,outcome,allowIpcStop,calls,exit:child.exitCode}));
            }
        }
    `],{encoding:'utf8',timeout:5000});
    assert.equal(result.status,0,result.stderr);
});

test('POSIX terminal group proof is retained across delayed child exit and repeated stop', () => {
    const result = spawnSync(process.execPath,['--input-type=module','-e',`
        import assert from 'node:assert/strict'; import {EventEmitter} from 'node:events';
        import {stopOwnedChild} from ${JSON.stringify(new URL('./mediflow.mjs',import.meta.url).href)};
        Object.defineProperty(process,'platform',{value:'linux'});
        let probes=0,signals=0;
        process.kill=(pid,signal)=>{
            assert.equal(pid,-424243);
            if(signal !== 0) {signals++;throw new Error('A retired group must never receive another signal');}
            if(++probes !== 1) throw new Error('The retired group ID now belongs to a successor');
            throw Object.assign(new Error('absent original group'),{code:'ESRCH'});
        };
        const child=new EventEmitter();Object.assign(child,{pid:424243,exitCode:null,signalCode:null});
        setTimeout(()=>{child.exitCode=0;child.emit('exit',0);},30);
        await stopOwnedChild(child,50);
        await stopOwnedChild(child,50);
        await new Promise(resolve=>setTimeout(resolve,60));
        assert.equal(probes,1);assert.equal(signals,0);assert.equal(child.listenerCount('exit'),0);
        for(const code of ['EPERM','EIO']) {
            let observations=0;
            process.kill=(pid,signal)=>{assert.equal(pid,-424244);assert.equal(signal,0);observations++;throw Object.assign(new Error(code),{code});};
            const terminalLeader=new EventEmitter();Object.assign(terminalLeader,{pid:424244,exitCode:0,signalCode:null});
            await assert.rejects(stopOwnedChild(terminalLeader,50),error=>error.code === 'MEDIFLOW_OWNED_STOP_UNCONFIRMED' && error.cause.code === code);
            assert.equal(terminalLeader.listenerCount('exit'),0);
            await new Promise(resolve=>setTimeout(resolve,60));assert.equal(observations,1);
        }
    `],{encoding:'utf8',timeout:2000});
    assert.equal(result.status,0,result.stderr);
});

test('POSIX stop drains the native reaped-child batch before signalling a group', {skip:process.platform === 'win32'}, t => {
    const result = spawnSync(process.execPath,['--input-type=module','-e',`
        import assert from 'node:assert/strict';import {spawn} from 'node:child_process';import {once} from 'node:events';
        import {stopOwnedChild} from ${JSON.stringify(new URL('./mediflow.mjs',import.meta.url).href)};
        const kill=process.kill.bind(process), children=[0,1].map(()=>spawn(process.execPath,['-e',"process.on('message',()=>process.exit(0));process.send('ready')"],{detached:true,stdio:['ignore','ignore','ignore','ipc']}));
        const closed=children.map(child=>once(child,'exit'));
        let pending,observed=null;const calls=[];
        try {
            await Promise.all(children.map(child=>new Promise((resolve,reject)=>{
                const timer=setTimeout(()=>reject(new Error('Owned child readiness timeout')),2000);
                child.once('message',()=>{clearTimeout(timer);resolve();});
                child.once('error',error=>{clearTimeout(timer);reject(error);});
            })));
            for(const child of children) child.once('exit',()=>{
                const other=children.find(value=>value!==child);
                if(pending || other.exitCode !== null || other.signalCode !== null) return;
                let absent=false;try{kill(other.pid,0);}catch(error){if(error.code !== 'ESRCH') throw error;absent=true;}
                if(!absent) return;
                observed={callbackPid:child.pid,reapedPid:other.pid,exitCode:other.exitCode,signalCode:other.signalCode};
                process.kill=(pid,signal)=>{
                    assert.equal(pid,-other.pid);calls.push({pid,signal});return true;
                };
                pending=stopOwnedChild(other,100);pending.catch(()=>{});
            });
            for(const child of children) child.send('exit');
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);
            await Promise.all(closed);
            assert.ok(observed,'Native pending exit window was not reached');
            await assert.rejects(pending,error=>error.code === 'MEDIFLOW_OWNED_STOP_UNCONFIRMED');
            assert.deepEqual(calls.filter(call=>call.signal !== 0),[],'A reaped leader with a pending Node callback authorised a signal');
            const count=calls.length;
            await new Promise(resolve=>setTimeout(resolve,120));assert.equal(calls.length,count);
            assert.equal(children.reduce((total,child)=>total+child.listenerCount('exit'),0),0);
            console.log(JSON.stringify({node:process.version,uv:process.versions.uv,observed,calls,cleanupConfirmed:true}));
        } finally {
            process.kill=kill;
            for(const child of children) if(child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            await Promise.all(closed);
        }
    `],{encoding:'utf8',timeout:5000});
    assert.equal(result.status,0,result.stdout+result.stderr);
        t.diagnostic(result.stdout.trim());
});

for (const scenario of ['terminal-first','signal-terminal-first','retry-after-failure','before-term','pending-exit-callback','after-term','before-kill','owned-leader-alive','deadline-before-kill','deadline-without-exit']) {
    test(`POSIX ambiguous group never receives an unowned signal: ${scenario}`, t => {
        const result = spawnSync(process.execPath,['--input-type=module','-e',`
            import assert from 'node:assert/strict'; import {EventEmitter} from 'node:events';
            import {stopOwnedChild} from ${JSON.stringify(new URL('./mediflow.mjs',import.meta.url).href)};
            Object.defineProperty(process,'platform',{value:'linux'});
            const scenario=${JSON.stringify(scenario)}, child=new EventEmitter(), calls=[];
            Object.assign(child,{pid:424245,exitCode:scenario === 'terminal-first' ? 0 : null,signalCode:scenario === 'signal-terminal-first' ? 'SIGTERM' : null});
            let probes=0,absent=false,escalationDue=false,now=0;
            const timers=new Set(),immediates=new Set();
            Date.now=()=>now;
            globalThis.setTimeout=(fn,ms,...args)=>{const handle={fn:()=>fn(...args),due:now+ms,delay:ms};timers.add(handle);return handle;};
            globalThis.clearTimeout=handle=>{timers.delete(handle);};
            globalThis.setImmediate=(fn,...args)=>{const handle=()=>fn(...args);immediates.add(handle);return handle;};
            globalThis.clearImmediate=handle=>{immediates.delete(handle);};
            const runImmediates=()=>{for(const handle of [...immediates]) if(immediates.delete(handle)) handle();};
            const advance=ms=>{
                const target=now+ms;
                for(;;) {
                    const handle=[...timers].filter(timer=>timer.due<=target).sort((left,right)=>left.due-right.due)[0];
                    if(!handle) break;
                    now=handle.due;timers.delete(handle);if(handle.delay === 12) escalationDue=true;handle.fn();
                }
                now=target;
            };
            process.kill=(pid,signal)=>{
                assert.equal(pid,-child.pid);calls.push({signal,terminal:child.exitCode !== null || child.signalCode !== null,at:now});
                if(signal === 0) {
                    if(absent) throw Object.assign(new Error('original group absent'),{code:'ESRCH'});
                    probes++;
                    if(scenario === 'before-term') child.exitCode=0;
                    if(scenario === 'before-kill' && escalationDue) child.exitCode=0;
                    return true;
                }
                if(signal === 'SIGTERM') {
                    if(scenario === 'retry-after-failure') {child.exitCode=0;throw Object.assign(new Error('owned command failed'),{code:'EPERM'});}
                    if(scenario === 'after-term') setTimeout(()=>{child.exitCode=0;},2);
                }
                if(signal === 'SIGKILL' && scenario === 'owned-leader-alive') {
                    absent=true;child.signalCode='SIGKILL';child.emit('exit',null,'SIGKILL');
                }
                return true;
            };
            if(scenario === 'pending-exit-callback') queueMicrotask(()=>{child.exitCode=0;child.emit('exit',0);});
            const completed=stopOwnedChild(child,25).then(()=>({ok:true}),error=>({error}));
            await Promise.resolve();
            runImmediates();
            if(['after-term','before-kill','owned-leader-alive','deadline-before-kill','deadline-without-exit'].includes(scenario)) {
                advance(12);
                if(scenario === 'deadline-before-kill') now=25;
                runImmediates();
                if(scenario === 'deadline-without-exit') advance(13);
            }
            const outcome=await completed;
            console.log(JSON.stringify({phase:'completion-checkpoint',scenario,now,calls,
                outcome:outcome.error ? {code:outcome.error.code,cause:outcome.error.cause?.message} : {ok:true},
                timers:timers.size,pendingTimers:[...timers].map(({due,delay})=>({due,delay})),
                immediates:immediates.size,exitListeners:child.listenerCount('exit')}));
            if(scenario === 'owned-leader-alive') assert.equal(outcome.ok,true);
            else assert.equal(outcome.error?.code,'MEDIFLOW_OWNED_STOP_UNCONFIRMED');
            if(scenario.startsWith('deadline-')) assert.match(outcome.error.cause.message,/Exit.*non osservato/u);
            assert.equal(timers.size,0);assert.equal(immediates.size,0);
            const signals=calls.filter(call=>call.signal !== 0);
            const expectedSignals=['owned-leader-alive','deadline-without-exit'].includes(scenario) ? ['SIGTERM','SIGKILL']
                : ['retry-after-failure','after-term','before-kill','deadline-before-kill'].includes(scenario) ? ['SIGTERM'] : [];
            assert.deepEqual(signals.map(call=>call.signal),expectedSignals);
            assert.ok(signals.every(call=>!call.terminal),'A non-null signal was sent after the leader became terminal');
            assert.ok(signals.every(call=>call.at<25),'A non-null signal was sent at or after the deadline');
            assert.equal(child.listenerCount('exit'),0);
            if(scenario !== 'owned-leader-alive') {
                child.exitCode=0;
                const count=calls.length;
                await assert.rejects(stopOwnedChild(child,25),error=>error.code === 'MEDIFLOW_OWNED_STOP_UNCONFIRMED');
                assert.equal(calls.slice(count).filter(call=>call.signal !== 0).length,0,'Explicit retry signalled an ambiguous successor');
                assert.equal(timers.size,0);assert.equal(immediates.size,0);
            } else {
                const count=calls.length;
                await stopOwnedChild(child,25);
                assert.equal(calls.length,count,'A repeated stop observed the retired group');
                assert.equal(timers.size,0);assert.equal(immediates.size,0);
            }
            console.log(JSON.stringify({phase:'follow-up-checkpoint',scenario,now,timers:timers.size,immediates:immediates.size,exitListeners:child.listenerCount('exit')}));
            assert.equal(child.listenerCount('exit'),0);
            const count=calls.length;
            child.emit('exit',child.exitCode,child.signalCode);
            advance(40);runImmediates();
            assert.equal(calls.length,count,'A late timer observed or signalled a successor');
            assert.equal(child.listenerCount('exit'),0);
            assert.equal(timers.size,0);assert.equal(immediates.size,0);
            console.log(JSON.stringify({phase:'after-late-drain',scenario,now,signals,probes,lateCalls:false,timers:timers.size,immediates:immediates.size,exitListeners:child.listenerCount('exit')}));
        `],{encoding:'utf8',timeout:2000});
        assert.equal(result.status,0,result.stdout+result.stderr);
        t.diagnostic(result.stdout.trim());
    });
}

import { launcherConfigDirectory, localUiArchiveLock, prepareLauncherState } from './launcher-state.mjs';

test('launcher configuration follows the operating system, independently of the archive', () => {
    assert.equal(launcherConfigDirectory({ platform: 'darwin', home: '/Users/synthetic', env: {} }), '/Users/synthetic/Library/Application Support/MediFlow/launcher');
    assert.equal(launcherConfigDirectory({ platform: 'linux', home: '/home/synthetic', env: {} }), '/home/synthetic/.config/mediflow/launcher');
    assert.equal(launcherConfigDirectory({ platform: 'linux', home: '/home/synthetic', env: { XDG_CONFIG_HOME: '/custom/config' } }), '/custom/config/mediflow/launcher');
    assert.equal(launcherConfigDirectory({ platform: 'win32', home: 'C:\\Users\\synthetic', env: { APPDATA: 'C:\\Roaming' } }), 'C:\\Roaming\\MediFlow\\launcher');
    assert.throws(() => launcherConfigDirectory({ platform: 'linux', home: '/home/synthetic', env: { XDG_CONFIG_HOME: 'relative' } }));
});

function launcherStateFixture(t) {
    const home = mkdtempSync(path.join(tmpdir(), 'mediflow-launcher-state-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const dataDir = path.join(home, 'archive');
    const options = { home, env: { MEDIFLOW_DATA_DIR: dataDir, APPDATA: path.join(home, 'Roaming'), XDG_CONFIG_HOME: path.join(home, 'config') } };
    return { home, dataDir, options };
}

test('launcher preferences and ownership never create or write to the selected archive', t => {
    const { home, dataDir, options } = launcherStateFixture(t);
    const state = prepareLauncherState(repoRoot, options);
    assert.equal(existsSync(dataDir), false);
    mkdirSync(dataDir);
    writeFileSync(path.join(dataDir, 'clinical-backup.zip'), 'untouched');
    atomicJson(state.preferencesFile, { schemaVersion: 1, choice: 'web' });
    claimLauncher(state.lockDirectory, cleanIdentity);
    assert.deepEqual(prepareLauncherState(repoRoot, options), state);
    assert.deepEqual(readdirSync(dataDir), ['clinical-backup.zip']);
    assert.equal(readFileSync(path.join(dataDir, 'clinical-backup.zip'), 'utf8'), 'untouched');
    const other = path.join(home, 'other-source');
    mkdirSync(other);
    assert.notEqual(prepareLauncherState(other, options).preferencesFile, state.preferencesFile);
    if (process.platform !== 'win32') {
        for (const directory of [path.dirname(path.dirname(state.preferencesFile)), path.dirname(state.preferencesFile), state.lockDirectory]) {
            assert.equal(statSync(directory).mode & 0o777, 0o700);
        }
        for (const file of [state.preferencesFile, launcherReceiptFile(state.lockDirectory)]) {
            assert.equal(statSync(file).mode & 0o777, 0o600);
        }
    }
});

test('migration moves only exact launcher preferences and an inactive receipt for this source', t => {
    const { dataDir, options } = launcherStateFixture(t);
    mkdirSync(dataDir);
    const state = prepareLauncherState(repoRoot, options);
    const lock = path.join(dataDir, path.basename(state.lockDirectory));
    mkdirSync(lock);
    atomicJson(path.join(lock, 'instance.json'), { pid: 2147483647, checkoutPath: repoRoot });
    atomicJson(path.join(dataDir, 'launcher-preferences.json'), { schemaVersion: 1, choice: 'web' });
    writeFileSync(path.join(dataDir, 'backup.db'), 'untouched');
    prepareLauncherState(repoRoot, options);
    assert.deepEqual(readdirSync(dataDir), ['backup.db']);
    assert.equal(JSON.parse(readFileSync(state.preferencesFile)).choice, 'web');
    assert.equal(JSON.parse(readFileSync(path.join(path.dirname(state.preferencesFile), 'legacy-instance.json'))).checkoutPath, repoRoot);
});

test('migration preserves unknown files, symlinks and active launcher ownership', t => {
    const { dataDir, options } = launcherStateFixture(t);
    mkdirSync(dataDir);
    const state = prepareLauncherState(repoRoot, options);
    const lock = path.join(dataDir, path.basename(state.lockDirectory));
    mkdirSync(lock);
    atomicJson(path.join(lock, 'instance.json'), { pid: process.pid, checkoutPath: repoRoot });
    assert.throws(() => prepareLauncherState(repoRoot, options), /ancora in corso/u);
    atomicJson(path.join(lock, 'instance.json'), { pid: 2147483647, checkoutPath: '/unknown-source' });
    atomicJson(path.join(dataDir, 'launcher-preferences.json'), { schemaVersion: 1, choice: 'web', unknown: true });
    prepareLauncherState(repoRoot, options);
    assert.equal(existsSync(lock), true);
    assert.equal(existsSync(state.preferencesFile), false);
    rmSync(path.join(dataDir, 'launcher-preferences.json'));
    atomicJson(state.preferencesFile, { schemaVersion: 1, choice: 'agenti' });
    symlinkSync(state.preferencesFile, path.join(dataDir, 'launcher-preferences.json'));
    prepareLauncherState(repoRoot, options);
    assert.equal(readFileSync(path.join(dataDir, 'launcher-preferences.json'), 'utf8'), readFileSync(state.preferencesFile, 'utf8'));
});

test('migration preserves both preferences when a newer configuration already exists', t => {
    const { dataDir, options } = launcherStateFixture(t);
    mkdirSync(dataDir);
    const state = prepareLauncherState(repoRoot, options);
    atomicJson(state.preferencesFile, { schemaVersion: 1, choice: 'agenti' });
    atomicJson(path.join(dataDir, 'launcher-preferences.json'), { schemaVersion: 1, choice: 'web' });
    prepareLauncherState(repoRoot, options);
    assert.deepEqual(readdirSync(dataDir), []);
    assert.equal(JSON.parse(readFileSync(state.preferencesFile)).choice, 'agenti');
    assert.ok(readdirSync(path.dirname(state.preferencesFile)).some(name => name.includes('.migrated-')));
});


test('overlapping configuration and archive paths fail before creating either directory', t => {
    const { home, options } = launcherStateFixture(t);
    const config = path.join(home, 'overlap');
    const platform = process.platform === 'win32' ? 'win32' : 'linux';
    const overlapping = { ...options, platform, env: platform === 'win32' ? { APPDATA: config, MEDIFLOW_DATA_DIR: config } : { XDG_CONFIG_HOME: config, MEDIFLOW_DATA_DIR: config } };
    assert.throws(() => prepareLauncherState(repoRoot, overlapping), /si sovrappone/u);
    assert.equal(existsSync(config), false);
    overlapping.env.MEDIFLOW_DATA_DIR = path.join(config, platform === 'win32' ? 'MediFlow/launcher/clinical' : 'mediflow/launcher/clinical');
    assert.throws(() => prepareLauncherState(repoRoot, overlapping), /si sovrappone/u);
    assert.equal(existsSync(config), false);
});


test('cold plugin startup forwards ordinary launcher environment and preserves the remembered choice', t => {
    const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-plugin-environment-')));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const source = path.join(directory, 'source'), data = path.join(directory, 'data');
    mkdirSync(source); mkdirSync(data);
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
        import { registerHooks } from 'node:module';
        import { EventEmitter } from 'node:events';
        const launcherHelpers = ${JSON.stringify(new URL('./launcher-helpers.mjs', import.meta.url).href)};
        const launcherState = ${JSON.stringify(new URL('./launcher-state.mjs', import.meta.url).href)};
        globalThis.captureSpawn = (_exe, args, options) => {
            process.stdout.write(JSON.stringify({ args, env: options.env }));
            const child = new EventEmitter(); child.unref = () => {};
            queueMicrotask(() => child.emit('error', new Error('synthetic-stop')));
            return child;
        };
        registerHooks({ load(url, context, nextLoad) {
            if (url === launcherHelpers) return { format: 'module', shortCircuit: true, source:
                'export const readProductIdentity = () => ({ worktreeHash: "clean", revision: "aaaaaaaaaaaa" }); export const probeRunningInstance = () => {};'};
            if (url === launcherState) return { format: 'module', shortCircuit: true, source:
                'export const localUiArchiveLock = () => ' + JSON.stringify(${JSON.stringify(path.join(directory, 'launcher'))}) + '; export const prepareLauncherState = () => ({ lockDirectory: ' + JSON.stringify(${JSON.stringify(directory)}) + ' });' };
            if (url === 'node:child_process') return { format: 'module', shortCircuit: true, source:
                'export const spawn = globalThis.captureSpawn;' };
            return nextLoad(url, context);
        } });
        const { createLocalUiRuntimeNavigator } = await import(${JSON.stringify(new URL('./local-ui-runtime.mjs', import.meta.url).href)});
        const navigate = createLocalUiRuntimeNavigator({ sourceRoot: ${JSON.stringify(source)}, dataDir: ${JSON.stringify(data)}, revision: 'a'.repeat(40) });
        try { await navigate('history', new AbortController().signal); } catch (error) {
            if (error.message !== 'navigation_unavailable') throw error;
        }
    `], { encoding: 'utf8', env: { ...process.env,
        HOME: directory, LANG: 'it_IT.UTF-8', TMPDIR: directory, XDG_CONFIG_HOME: path.join(directory, 'config'),
        MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1', SYNTHETIC_E2E_FLAG: '1',
        MEDIFLOW_PLUGIN_TEST_SECRET: 'never-forward', NODE_OPTIONS: '',
        MEDIFLOW_ATHENA_MLX_GENERATE_BIN: '/synthetic/runner', MEDIFLOW_ATHENA_MODEL_DIR: '/synthetic/model',
        MEDIFLOW_ATHENA_MLX_PYTHON: '3.12', MEDIFLOW_ATHENA_MLX_LM_PACKAGE: 'mlx-lm==0.29.1',
        MEDIFLOW_ATHENA_MAX_TOKENS: '512', MEDIFLOW_ATHENA_SEED: '17', MEDIFLOW_UVX_BIN: '/synthetic/uvx',
    } });
    assert.equal(result.status, 0, result.stderr);
    const { args, env } = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(env).filter(key => /E2E/iu.test(key)), []);
    for (const [key, value] of Object.entries({ HOME: directory, LANG: 'it_IT.UTF-8', TMPDIR: directory,
        XDG_CONFIG_HOME: path.join(directory, 'config'), MEDIFLOW_DATA_DIR: data })) assert.equal(env[key], value, key);
    for (const name of ['MEDIFLOW_ATHENA_MLX_GENERATE_BIN', 'MEDIFLOW_ATHENA_MODEL_DIR', 'MEDIFLOW_ATHENA_MLX_PYTHON',
        'MEDIFLOW_ATHENA_MLX_LM_PACKAGE', 'MEDIFLOW_ATHENA_MAX_TOKENS', 'MEDIFLOW_ATHENA_SEED', 'MEDIFLOW_UVX_BIN']) {
        assert.equal(env[name], ({ MEDIFLOW_ATHENA_MLX_GENERATE_BIN: '/synthetic/runner', MEDIFLOW_ATHENA_MODEL_DIR: '/synthetic/model',
          MEDIFLOW_ATHENA_MLX_PYTHON: '3.12', MEDIFLOW_ATHENA_MLX_LM_PACKAGE: 'mlx-lm==0.29.1',
          MEDIFLOW_ATHENA_MAX_TOKENS: '512', MEDIFLOW_ATHENA_SEED: '17', MEDIFLOW_UVX_BIN: '/synthetic/uvx' })[name], name);
    }
    assert.equal(env.MEDIFLOW_PLUGIN_TEST_SECRET, undefined);
    assert.equal(env.NODE_OPTIONS, undefined);
    assert.equal(env.PATH, `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`);
    assert.deepEqual(args.slice(1), ['--riusa']);
});

async function waitForFixtureClose(closed, timeoutMs = 5000) {
    let timer;
    try {
        return await Promise.race([closed, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Owned fixture process did not close.')), timeoutMs);
        })]);
    } finally { clearTimeout(timer); }
}

async function stopFixtureChild(child, closed) {
    if (child.exitCode === null && child.signalCode === null) {
        if (process.platform === 'win32') {
            const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { encoding: 'utf8', timeout: 5000 });
            assert.ifError(result.error);
            assert.equal(result.status, 0, result.stdout + result.stderr);
        } else assert.equal(child.kill('SIGTERM'), true);
    }
    await waitForFixtureClose(closed);
}

const ordinaryFixtureCleanups = new WeakMap();

function registerOrdinaryFixtureCleanup(t, cleanup) {
    let cleanups = ordinaryFixtureCleanups.get(t);
    if (!cleanups) {
        cleanups = [];
        ordinaryFixtureCleanups.set(t, cleanups);
        t.after(async () => {
            const errors = [];
            for (const close of cleanups) try { await close(); } catch (error) { errors.push(error); }
            if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join('\n'));
        });
    }
    cleanups.push(cleanup);
}

async function ordinaryLauncherFixture(t, remembered, args = [], reuse = true, webIdentity = true, overrides = {}, initialOwner = null, lifecycle = null, voice = {}) {
    const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-ordinary-launcher-~')));
    const source = path.join(directory, 'source'), home = path.join(directory, 'home'), data = path.join(directory, 'data');
    mkdirSync(path.join(source, 'scripts'), { recursive: true }); mkdirSync(home); mkdirSync(data);
    const stopControl = path.join(directory, 'stop.json'), runtimePid = path.join(directory, 'runtime-pid.json');
    const groupHistory = path.join(directory,'owned-groups.ndjson'), groupCleanup = path.join(directory,'owned-group-cleanup');
    const stopTrace = path.join(directory, 'stop-trace.ndjson'), stopLoader = path.join(directory, 'stop-loader.mjs');
    const startupGate = path.join(directory, 'startup.release'), stopExitGate = path.join(directory, 'stop-exit.release');
    const stopExitRequest = path.join(directory, 'stop-exit.request');
    const observationFile = path.join(directory, 'stop-observation.ndjson'), ownerLoader = path.join(directory, 'owner-loader.mjs');
    const controlRequest = path.join(directory, 'drain-request.json'), controlReply = path.join(directory, 'drain-reply.json');
    const fixtureGeneration = crypto.randomUUID();
    const simulatedWindowsBootstrap = !lifecycle?.job && (lifecycle?.platform === 'win32' || process.env.MEDIFLOW_FIXTURE_STOP_DENY_PLATFORM === 'win32');
    writeFileSync(ownerLoader, String.raw`
            ${simulatedWindowsBootstrap ? windowsBootstrapFixture(source) : ''}
            import fs from 'node:fs'; import cp from 'node:child_process'; import crypto from 'node:crypto';
            import { registerHooks, syncBuiltinESMExports } from 'node:module';
            const {initializeWindowsSystemCommand: initializeFixtureSystemCommand} = await import(${JSON.stringify(pathToFileURL(path.join(source, 'scripts/windows-system-command.mjs')).href)});
            const fixtureSystemStop = ${simulatedWindowsBootstrap} ? fixtureTaskkill : initializeFixtureSystemCommand();
            const owned = new Map(), spawn = cp.spawn, run = cp.spawnSync, kill = process.kill.bind(process);
            const record = value => {
                const event = { actualOS: process.platform, ...owned.get(value.pid)?.identity, ...value, at: Date.now(), monotonicNs: process.hrtime.bigint().toString() };
                fs.appendFileSync(${JSON.stringify(observationFile)}, JSON.stringify(event) + '\n');
                process.stderr.write('FIXTURE_STOP_OBSERVATION ' + JSON.stringify(event) + '\n');
            };
            globalThis[Symbol.for('mediflow.fixture.stop-observation')] = record;
            globalThis[Symbol.for('mediflow.fixture.windows-job')] = async (child, owner) => {
                record({type:'simulated-job-created',pid:child.pid});
                const closed = new Promise(resolve => child.once('close', () => {
                    record({type:'simulated-job-closed',pid:child.pid}); resolve();
                }));
                if (${Boolean(lifecycle?.guardianGate)}) await new Promise(resolve => {
                    const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(startupGate)})) { clearInterval(timer); resolve(); } }, 10);
                });
                record({type:'simulated-job-ready',pid:child.pid});
                return {closed, owner:owner.token, async stop() {
                    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
                    await closed;
                }};
            };

            process.kill = (target, signal) => {
                const child = owned.get(Math.abs(target))?.child;
                if (!child) return kill(target, signal);
                const fields = { type: 'owned-os-call', pid: child.pid, target, signal };
                try {
                    const result = kill(target, signal);
                    record({ ...fields, result, exitCode: child.exitCode, signalCode: child.signalCode });
                    return result;
                } catch (error) {
                    record({ ...fields, error: { code: error.code, message: error.message }, exitCode: child.exitCode, signalCode: child.signalCode });
                    throw error;
                }
            };
            cp.spawn = (executable, argv, options) => {
                if (executable === process.execPath && argv.length === 1 && argv[0] === ${JSON.stringify(path.join(source, 'scripts/local-api-tls-proxy.mjs'))}) {
                    const proxy = spawn(executable, argv, options);
                    record({type:'lan-proxy-created',pid:proxy.pid});
                    proxy.once('exit',()=>record({type:'lan-proxy-exit',pid:proxy.pid}));
                    return proxy;
                }
                if (executable === '/usr/bin/sandbox-exec' && argv.at(-1)?.endsWith('/mediflow-voice')) {
                    const service = spawn(executable, argv, options);
                    record({type:'voice-created',pid:service.pid});
                    service.once('exit',()=>record({type:'voice-exit',pid:service.pid}));
                    return service;
                }
                if (${Boolean(lifecycle?.job)} && argv.includes(${JSON.stringify(path.join(source,'scripts/windows-runtime-job-helper.mjs'))})) {
                    const helper = spawn(executable, argv, options);
                    record({type:'job-helper-created',pid:helper.pid});
                    helper.once('close',()=>record({type:'job-helper-exit',pid:helper.pid}));
                    return helper;
                }
                if (${Boolean(lifecycle?.preparationFailure)} && executable === process.execPath && argv[0] === '-e') {
                    record({type:'preparation-created'});
                    const child = spawn(executable, ['-e', ${JSON.stringify(`
                        const fs = require('node:fs');
                        process.once('message', () => {
                            console.error('FIXTURE_PREPARATION_WAITING');
                            const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(startupGate)})) { clearInterval(timer); process.exit(1); } }, 10);
                        });
                    `)}], options);
                    child.once('close', () => record({type:'preparation-closed',pid:child.pid}));
                    return child;
                }
                if (${Boolean(lifecycle?.preparationGate)} && (executable === 'npm' || (executable === process.execPath && argv[0] === '-e'))) {
                    executable = process.execPath;
                    argv = ['-e', ${JSON.stringify(`
                        const fs = require('node:fs'), {spawn} = require('node:child_process');
                        const prepare = () => {
                            const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(`
                                const fs = require('node:fs');
                                process.on('SIGTERM', () => {});
                                setInterval(() => { if (fs.existsSync(${JSON.stringify(startupGate)})) process.exit(0); }, 10);
                                process.send({ready:true});
                            `)}], {stdio:['ignore','ignore','inherit','ipc']});
                            descendant.once('message', () => console.error('FIXTURE_PREPARATION_WAITING'));
                            descendant.once('close', () => process.exit(0));
                            process.on('SIGTERM', () => process.exit(0));
                        };
                        if (process.connected) process.once('message', prepare); else prepare();
                    `)}];
                } else if (executable !== process.execPath || ![${JSON.stringify(path.join(source, 'scripts/source-runtime.mjs'))}, ${JSON.stringify(path.join(source, 'node_modules/next/dist/bin/next'))}].includes(argv[0])) throw new Error('FIXTURE_FOREIGN_CHILD_DENIED');
                const inheritedStderr = options.stdio[2] === 2;
                const child = spawn(executable, argv, inheritedStderr ? { ...options, stdio: [options.stdio[0], options.stdio[1], 'pipe'] } : options);
                if (inheritedStderr) child.stderr.on('data', bytes => process.stderr.write(bytes));
                const identity = { pid: child.pid, inheritedStderr, node: process.version, execPath: process.execPath, uv: process.versions.uv, generation: crypto.randomUUID(), parentPid: process.pid, executable, argv,
                    pgid: process.platform !== 'win32' && options.detached ? child.pid : null, detached: options.detached };
                const exited = new Promise(resolve => child.once('exit', (code, signal) => { record({ type: 'child-exit', pid: child.pid, code, signal }); resolve(); }));
                const stderrClosed = new Promise(resolve => child.stderr.once('close', () => { record({ type: 'child-stderr-close', pid: child.pid }); resolve(); }));
                owned.set(child.pid, { child, identity, terminal: Promise.all([exited, stderrClosed]) });
                record({ type: 'child-created', pid: child.pid });
                return child;
            };
            if (${process.env.MEDIFLOW_FIXTURE_STOP_DENY === '1'}) {
                process.kill = (pid, signal) => {
                    if (signal !== 0 && [...owned.values()].some(({identity}) => pid === identity.pid || pid === -identity.pgid)) {
                        throw Object.assign(new Error('SYNTHETIC_OBSERVED_STOP_EPERM'), { code: 'EPERM' });
                    }
                    return kill(pid, signal);
                };
                cp.spawnSync = (executable, argv, ...rest) => {
                    if (argv?.[0] !== '/pid') return run(executable, argv, ...rest);
                    if (executable !== fixtureSystemStop) throw new Error('FIXTURE_UNADMITTED_STOP_COMMAND');
                    if (!owned.has(Number(argv[1]))) throw new Error('FIXTURE_FOREIGN_CHILD_DENIED');
                    return { status: null, error: Object.assign(new Error('SYNTHETIC_OBSERVED_STOP_EPERM'), { code: 'EPERM' }) };
                };
            }
            syncBuiltinESMExports();
            registerHooks({ load(url, context, next) {
                if (${lifecycle?.job === 'simulated'} && url === ${JSON.stringify(pathToFileURL(path.join(source,'scripts/windows-runtime-job.mjs')).href)}) {
                    return {format:'module',shortCircuit:true,source:'export const containWindowsWeb = globalThis[Symbol.for("mediflow.fixture.windows-job")];'};
                }
                const result = next(url, context);
                if (url === ${JSON.stringify(pathToFileURL(path.join(source, 'scripts/mediflow.mjs')).href)}) {
                    record({ type: 'hook-active', url, node: process.version, execPath: process.execPath, uv: process.versions.uv });
                    let text = String(result.source);
                    if (${Boolean(lifecycle?.preparationFailure)}) {
                        const begin = text.indexOf('  const runNpm ='), end = text.indexOf('  const shutdown =',begin);
                        text = text.slice(0,begin) + text.slice(begin,end).replaceAll("process.platform === 'win32'", 'true') + text.slice(end);
                    }
                    const from = text.indexOf('export async function stopOwnedChild'), to = text.indexOf('export function installDesktopEntry', from);
                    if (from < 0 || to < from) throw new Error('FIXTURE_STOP_HELPER_NOT_FOUND');
                    let helper = text.slice(from, to).replace('if (settled) return;',
                        'if (settled) return; globalThis[Symbol.for("mediflow.fixture.stop-observation")]({type:"stop-result",pid:child.pid,windowsTreeStopped,originalExitObserved,groupAbsent,exitCode:child.exitCode,signalCode:child.signalCode,cause:cause ? {code:cause.code,message:cause.message} : null});');
                    if (${process.env.MEDIFLOW_FIXTURE_STOP_DENY_PLATFORM === 'win32'}) helper = helper.replaceAll('process.platform', '"win32"');
                    result.source = text.slice(0, from) + helper + text.slice(to);
                }
                return result;
            }});
            const drainOwned = async () => {
                record({ type: 'cleanup-start' });
                if (${Boolean(lifecycle?.group)}) {
                    fs.writeFileSync(${JSON.stringify(groupCleanup)}, 'owned fixture cleanup');
                    const deadline = Date.now() + 2000;
                    for (const {identity} of owned.values()) for (;;) {
                        try { kill(-identity.pgid, 0); }
                        catch (error) { if (error.code === 'ESRCH') break; throw error; }
                        if (Date.now() >= deadline) throw new Error('FIXTURE_COOPERATIVE_GROUP_STILL_PRESENT');
                        await new Promise(resolve => setTimeout(resolve, 10));
                    }
                } else for (const {child} of owned.values()) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
                await Promise.all([...owned.values()].map(({terminal}) => terminal));
                for (const {identity} of owned.values()) if (identity.pgid !== null) {
                    try { kill(-identity.pgid, 0); }
                    catch (error) {
                        if (error.code !== 'ESRCH') throw error;
                        record({ type: 'drain-group-absent', pid: identity.pid }); continue;
                    }
                    throw new Error('FIXTURE_OWNED_GROUP_STILL_PRESENT');
                }
                record({ type: 'cleanup-children-terminal' });
            };
            const reply = (request, error = null) => {
                const result = { fixtureGeneration: ${JSON.stringify(fixtureGeneration)}, requestId: request.requestId, pid: process.pid,
                    error: error ? { code: error.code, message: error.message } : null };
                const temporary = ${JSON.stringify(controlReply)} + '.tmp';
                fs.writeFileSync(temporary, JSON.stringify(result), { mode: 0o600 });
                fs.renameSync(temporary, ${JSON.stringify(controlReply)});
                record({ type: 'control-replied', ...result });
            };
            const controlTimer = setInterval(() => {
                if (!fs.existsSync(${JSON.stringify(controlRequest)})) return;
                clearInterval(controlTimer);
                let request;
                try {
                    request = JSON.parse(fs.readFileSync(${JSON.stringify(controlRequest)}, 'utf8'));
                    if (request.fixtureGeneration !== ${JSON.stringify(fixtureGeneration)} || request.pid !== process.pid || typeof request.requestId !== 'string') throw new Error('FIXTURE_CONTROL_SCOPE_DENIED');
                    record({ type: 'control-received', ...request });
                } catch (error) { record({ type: 'control-error', message: error.message }); return; }
                drainOwned().then(() => {
                    if (${JSON.stringify(process.env.MEDIFLOW_FIXTURE_CONTROL_FAULT)} === 'reply-error') throw Object.assign(new Error('SYNTHETIC_FIXTURE_CONTROL_DELIVERY'), { code: 'SYNTHETIC_FIXTURE_CONTROL_DELIVERY' });
                    if (${JSON.stringify(process.env.MEDIFLOW_FIXTURE_CONTROL_FAULT)} === 'terminal-before-reply') {
                        record({ type: 'control-terminal-before-reply', requestId: request.requestId });
                        process.exit(1);
                    }
                    reply(request);
                }).catch(error => { record({ type: 'control-error', code: error.code, message: error.message }); reply(request, error); })
                    .catch(error => process.stderr.write('FIXTURE_CONTROL_REPLY_FAILED ' + error.message + '\n', () => {}));
            }, 10);
            controlTimer.unref();
    `);
    if (lifecycle) {
        atomicJson(stopControl, lifecycle);
        if (lifecycle.group) writeFileSync(path.join(source, 'scripts/group-descendant.mjs'), `
            import http from 'node:http'; import fs from 'node:fs';
            fs.appendFileSync(${JSON.stringify(observationFile)}, JSON.stringify({type:'descendant-runtime',pid:process.pid,generation:process.argv[2],node:process.version,execPath:process.execPath,uv:process.versions.uv,actualOS:process.platform,at:Date.now()})+'\\n');
            setInterval(() => { if(fs.existsSync(${JSON.stringify(groupCleanup)})) process.exit(0); },10);
            process.on('SIGTERM', () => {});
            process.once('exit', code => fs.appendFileSync(${JSON.stringify(observationFile)}, JSON.stringify({type:'descendant-terminal',pid:process.pid,generation:process.argv[2],code,at:Date.now()})+'\\n'));
            const server = http.createServer((_request,response) => response.end('owned-descendant-alive'));
            server.listen(0, '127.0.0.1', () => process.send({pid:process.pid,port:server.address().port}));
        `);
        writeFileSync(stopLoader, `
            import fs from 'node:fs'; import cp from 'node:child_process';
            import { registerHooks, syncBuiltinESMExports } from 'node:module';
            const run = cp.spawnSync, nativeKill = process.kill.bind(process);
            const kill = (pid,signal) => {
                if (pid < 0 && !${Boolean(lifecycle.group)}) throw new Error('FIXTURE_NATIVE_GROUP_DENIED');
                return nativeKill(pid,signal);
            };
            const stop = (pid, signal) => {
                const owned = JSON.parse(fs.readFileSync(${JSON.stringify(runtimePid)})).pid;
                if (pid !== owned) throw new Error('FIXTURE_FOREIGN_PID_DENIED');
                const { failure } = JSON.parse(fs.readFileSync(${JSON.stringify(stopControl)}));
                fs.appendFileSync(${JSON.stringify(stopTrace)}, JSON.stringify({pid,signal,failure}) + '\\n');
                if (failure === 'error') throw Object.assign(new Error('SYNTHETIC_STOP_EPERM'), {code:'EPERM'});
                if (failure === 'status') return {status:1};
                if (failure === 'status-exit') { kill(pid, 'SIGTERM'); return {status:1}; }
                if (failure === 'no-exit') return {status:0};
                if (${Boolean(lifecycle.stopExitGate)}) {
                    const request = { pid, fixtureGeneration: ${JSON.stringify(fixtureGeneration)} };
                    fs.writeFileSync(${JSON.stringify(stopExitRequest)} + '.tmp', JSON.stringify(request), {mode:0o600});
                    fs.renameSync(${JSON.stringify(stopExitRequest)} + '.tmp', ${JSON.stringify(stopExitRequest)});
                    globalThis[Symbol.for('mediflow.fixture.stop-observation')]({type:'stop-exit-request',pid,status:0,simulatedStopPlatform:${JSON.stringify(lifecycle.platform)}});
                    return {status:0};
                }
                kill(pid, 'SIGTERM'); return {status:0};
            };
            cp.spawnSync = (command,args,...rest) => {
                if (args?.[0] !== '/pid') return run(command,args,...rest);
                if (command !== ${JSON.stringify(String.raw`C:\MediFlow OS\System32\taskkill.exe`)}) throw new Error('FIXTURE_UNADMITTED_STOP_COMMAND');
                if (args.length !== 4 || args[0] !== '/pid' || args[2] !== '/T' || args[3] !== '/F') throw new Error('FIXTURE_STOP_SCOPE_DENIED');
                try { return stop(Number(args[1]), 'taskkill'); } catch(error) { return {status:null,error}; }
            };
            process.kill = (pid,signal) => pid < 0 && ${Boolean(lifecycle.group)} ? (() => {
                const owned = JSON.parse(fs.readFileSync(${JSON.stringify(runtimePid)})).pid;
                if (pid !== -owned) throw new Error('FIXTURE_FOREIGN_GROUP_DENIED');
                const {failure} = JSON.parse(fs.readFileSync(${JSON.stringify(stopControl)}));
                if (signal === 0 && failure?.startsWith('probe-')) {
                    let terminal = false;
                    try { kill(owned,0); } catch(error) { if(error.code !== 'ESRCH') throw error; terminal = true; }
                    if (terminal) throw Object.assign(new Error('SYNTHETIC_GROUP_' + failure),{code:failure.slice(6)});
                }
                if (signal !== 0) fs.appendFileSync(${JSON.stringify(stopTrace)}, JSON.stringify({pid:owned,signal}) + '\\n');
                if (signal === 'SIGKILL' && failure === 'group-no-exit') return true;
                try { return kill(pid,signal); }
                catch(error) {
                    if(signal === 0) fs.appendFileSync(${JSON.stringify(stopTrace)},JSON.stringify({pid:owned,signal,error:error.code})+'\\n');
                    throw error;
                }
            })() : pid < 0 ? (() => {
                const owned = JSON.parse(fs.readFileSync(${JSON.stringify(runtimePid)})).pid;
                if (pid !== -owned) throw new Error('FIXTURE_FOREIGN_GROUP_DENIED');
                if (signal === 0) return kill(owned,0);
                const result = stop(owned,signal);
                if (result.status !== 0) throw Object.assign(new Error('SYNTHETIC_STOP_EPERM'),{code:'EPERM'});
                return true;
            })() : kill(pid,signal);
            syncBuiltinESMExports();
            process.on('message', frame => { if (frame?.type === 'fixture-signal') process.emit('SIGTERM'); });
            registerHooks({load(url,context,next) {
                const result = next(url,context);
                if (url === ${JSON.stringify(pathToFileURL(path.join(source, 'scripts/mediflow.mjs')).href)}) {
                    process.stderr.write('FIXTURE_STOP_PLATFORM ' + JSON.stringify({actualOS:process.platform,simulatedStopPlatform:${JSON.stringify(lifecycle.platform)},url}) + '\\n');
                    let text = String(result.source);
                    const from = text.indexOf('export async function stopOwnedChild'), to = text.indexOf('export function installDesktopEntry',from);
                    if (from < 0 || to < from) throw new Error('FIXTURE_STOP_HELPER_NOT_FOUND');
                    text = text.slice(0,from) + text.slice(from,to).replaceAll('process.platform', ${JSON.stringify(JSON.stringify(lifecycle.platform))}) + text.slice(to);
                    const stopCall = 'stopOwnedChild(child, 8000, { ownerRecord: childOwner })';
                    if (text.split(stopCall).length !== 2) throw new Error('FIXTURE_STOP_BUDGET_NOT_FOUND');
                    if (!${Boolean(lifecycle.group)}) {
                        const replaceOnce = (before, after) => {
                            if (text.split(before).length !== 2) throw new Error('FIXTURE_STOP_CLOCK_NOT_FOUND');
                            text = text.replace(before, after);
                        };
                        let helper = text.slice(from, to).replaceAll('Date.now()', '(fixtureNegative ? 0 : Date.now())');
                        helper = helper.replace('const ownerRecord = options.ownerRecord ?? null;',
                            'const fixtureNegative = JSON.parse(fs.readFileSync(' + ${JSON.stringify(JSON.stringify(stopControl))} + ')).failure !== null; const ownerRecord = options.ownerRecord ?? null;');
                        text = text.slice(0, from) + helper + text.slice(to);
                        replaceOnce('timer = setTimeout(expired, graceMs);', 'timer = fixtureNegative ? null : setTimeout(expired, graceMs);');
                        replaceOnce('forceTimer = setTimeout(force, Math.floor(graceMs / 2));', 'forceTimer = fixtureNegative ? null : setTimeout(force, Math.floor(graceMs / 2));');
                        replaceOnce('process.kill(-child.pid, signal);', "process.kill(-child.pid, signal); if (fixtureNegative) { if (signal === 'SIGTERM') forceTimer = setTimeout(force, 0); else timer = setTimeout(expired, 0); }");
                        replaceOnce('windowsTreeStopped = true;', 'windowsTreeStopped = true; if (fixtureNegative) timer = setTimeout(expired, 0);');
                    }
                    result.source = text.replace(stopCall, ${JSON.stringify(lifecycle.group ? 'stopOwnedChild(child, 600, { ownerRecord: childOwner })' : `stopOwnedChild(child, JSON.parse(fs.readFileSync(${JSON.stringify(stopControl)})).failure === null ? 8000 : 60, { ownerRecord: childOwner })`)})
                        .replace('const finish = cause => {', 'const finish = cause => { if(cause) process.stderr.write("FIXTURE_STOP_CAUSE " + cause.code + " " + cause.message + String.fromCharCode(10));');
                }
                return result;
            }});`);
    }
    for (const name of ['launcher-child-env.mjs', 'local-ui-navigation-deadline.mjs', 'mediflow.mjs', 'windows-system-command.mjs', 'mediflow-launcher-page.mjs', 'launcher-state.mjs', 'runtime-leases.mjs', 'windows-runtime-job-deadlines.mjs', 'windows-runtime-job.mjs', 'windows-runtime-job-helper.mjs', 'local-ui-web-identity.mjs', 'local-ui-pairing-transport.mjs', 'local-voice-service.mjs', 'local-voice-model-install.mjs', 'local-voice-web-endpoint.mjs', 'launcher-lan-proxy.mjs']) {
        const rawBytes = readFileSync(path.join(repoRoot, 'scripts', name), 'utf8');
        const bytes = name === 'mediflow.mjs' && !lifecycle?.job
            ? rawBytes.replaceAll("choice === 'web' && process.platform === 'win32'", 'false') : lifecycle?.job === 'simulated' && name === 'mediflow.mjs'
                ? rawBytes.replaceAll("choice === 'web' && process.platform === 'win32'", "choice === 'web'") : rawBytes;
        writeFileSync(path.join(source, 'scripts', name), name === 'mediflow.mjs' ? bytes.replace('const startOptionalOllama = () => {', 'const startOptionalOllama = () => { process.stderr.write(\"FIXTURE_OLLAMA_START\\n\"); return;') : bytes);
    }
    mkdirSync(path.join(source, 'packages/mcp/src'), { recursive: true });
    const intentContract = 'packages/mcp/src/local-ui-intents.mjs';
    writeFileSync(path.join(source, intentContract), readFileSync(path.join(repoRoot, intentContract)));
    writeFileSync(path.join(source, 'scripts/local-voice-binary.json'), voice.manifest
        ? JSON.stringify(voice.manifest, null, 2) + '\n'
        : readFileSync(path.join(repoRoot, 'scripts/local-voice-binary.json')));
    if (voice.installBytes !== undefined) {
        const target = path.join(source, 'native/local-voice/bin/darwin-arm64/mediflow-voice');
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, voice.installBytes, { mode: 0o755 });
    }
    mkdirSync(path.join(source, 'lib/security'), { recursive: true });
    for (const name of ['network-ingress-policy.mjs', 'loopback-ingress.mjs']) writeFileSync(path.join(source, 'lib/security', name), readFileSync(path.join(repoRoot, 'lib/security', name)));
    writeFileSync(path.join(source, 'lib/network-pairing-address.mjs'), readFileSync(path.join(repoRoot, 'lib/network-pairing-address.mjs')));
    writeFileSync(path.join(source, 'scripts/local-api-tls-proxy.mjs'), readFileSync(path.join(repoRoot, 'scripts/local-api-tls-proxy.mjs')));
    mkdirSync(path.join(source, 'lib/local-voice'), { recursive: true });
    writeFileSync(path.join(source, 'lib/local-voice/client.mjs'), readFileSync(path.join(repoRoot, 'lib/local-voice/client.mjs')));
    writeFileSync(path.join(source, 'lib/local-voice/model-install.mjs'), readFileSync(path.join(repoRoot, 'lib/local-voice/model-install.mjs')));
    mkdirSync(path.join(source, 'scripts/windows-launcher-bootstrap'), { recursive: true });
    writeFileSync(path.join(source, 'scripts/windows-launcher-bootstrap/index.mjs'),
        'export {loadSystemDirectoryBinding} from ' + JSON.stringify(new URL('./windows-launcher-bootstrap/index.mjs',import.meta.url).href) + ';');
    mkdirSync(path.join(source, 'node_modules/next'), { recursive: true });
    mkdirSync(path.join(source, 'node_modules/better-sqlite3'), { recursive: true });
    writeFileSync(path.join(source, 'node_modules/next/package.json'), '{}');
    writeFileSync(path.join(source, 'node_modules/better-sqlite3/package.json'), '{}');
    const identity = { version: '0.9.1', branch: 'synthetic', checkoutPath: source + path.sep, revision: 'aaaaaaaaaaaa', worktreeHash: remembered === 'sviluppo' ? 'fixture-dirty' : 'clean', sourceFingerprint: remembered === 'sviluppo' ? 'synthetic@aaaaaaaaaaaa:fixture-dirty' : 'synthetic@aaaaaaaaaaaa:clean' };
    writeFileSync(path.join(source, 'scripts/launcher-helpers.mjs'), `
        export * from ${JSON.stringify(new URL('./launcher-helpers.mjs', import.meta.url).href)};
        export const checkNode = () => ({ ok: true });
        export const knownMainUpdates = () => 0;
        export const openUrl = url => { process.stderr.write('FIXTURE_OPEN ' + url + '\\n'); return 0; };
        export const readProductIdentity = () => (${JSON.stringify(identity)});`);
    writeFileSync(path.join(source, 'scripts/source-runtime.mjs'), `
        import http from 'node:http';
        import fs from 'node:fs';
        import { spawn } from 'node:child_process';
        import crypto from 'node:crypto';
        import { installWebIdentityKey, ownedWebIdentityProof } from ${JSON.stringify(new URL('./local-ui-web-identity.mjs', import.meta.url).href)};
        import { installLocalUiWebNavigation } from ${JSON.stringify(new URL('./local-ui-web-navigation.mjs', import.meta.url).href)};
        import { installLocalVoiceEndpoint } from ${JSON.stringify(new URL('./local-voice-web-endpoint.mjs', import.meta.url).href)};
        import { localVoiceClient, localVoiceEndpointFromEnv } from ${JSON.stringify(new URL('../lib/local-voice/client.mjs', import.meta.url).href)};
        export const verifySourceRuntime = () => ({ identity: ${lifecycle?.preparationGate ? `fs.existsSync(${JSON.stringify(startupGate)}) ? ${JSON.stringify(identity)} :` : ''} ${JSON.stringify(lifecycle?.preparationFailure || lifecycle?.preparationGate ? {...identity,revision:'bbbbbbbbbbbb'} : identity)} });
        if (process.argv[1].endsWith('source-runtime.mjs')) {
            if (process.connected) installLocalVoiceEndpoint(process);
            if (process.env.MEDIFLOW_WEB_OWNER_GATE) await new Promise(resolve => {
                const receive = frame => {
                    if (frame.type !== 'mediflow-web-owner-start' || frame.nonce !== process.env.MEDIFLOW_WEB_OWNER_GATE) return;
                    const key = frame.webIdentityKey ?? process.env.MEDIFLOW_LOCAL_UI_WEB_SECRET;
                    if (!installWebIdentityKey(key)) return;
                    if (${Boolean(overrides.MEDIFLOW_LOCAL_API_TOKEN && voice.manifest)}) {
                        fs.appendFileSync(${JSON.stringify(observationFile)}, JSON.stringify({
                            type: 'web-identity-fingerprint', digest: crypto.hash('sha256', key),
                        }) + '\\n');
                    }
                    process.off('message', receive);
                    resolve();
                };
                process.on('message', receive);
            });
            fs.appendFileSync(${JSON.stringify(observationFile)}, JSON.stringify({type:'child-runtime',pid:process.pid,node:process.version,execPath:process.execPath,uv:process.versions.uv,actualOS:process.platform,at:Date.now()})+'\\n');
            ${lifecycle?.group ? `
                setInterval(() => { if(fs.existsSync(${JSON.stringify(groupCleanup)})) process.exit(0); },10);
                const generation = crypto.randomUUID();
                const descendant = spawn(process.execPath,[${JSON.stringify(path.join(source,'scripts/group-descendant.mjs'))},generation],{stdio:['ignore','ignore','pipe','ipc']});
                const recordDescendant = value => fs.appendFileSync(${JSON.stringify(observationFile)}, JSON.stringify({pid:descendant.pid,parentPid:process.pid,generation,actualOS:process.platform,node:process.version,execPath:process.execPath,...value,at:Date.now()})+'\\n');
                recordDescendant({type:'descendant-created'});
                descendant.stderr.resume();
                descendant.once('exit', (code,signal) => recordDescendant({type:'descendant-exit',code,signal}));
                descendant.stderr.once('close', () => recordDescendant({type:'descendant-stderr-close'}));
                fs.appendFileSync(${JSON.stringify(groupHistory)},JSON.stringify({pid:process.pid,descendantPid:descendant.pid,generation})+'\\n');
                const info = await new Promise((resolve,reject) => {
                    const timer = setTimeout(() => reject(new Error('Owned descendant readiness timeout')),2000);
                    descendant.once('message', value => {clearTimeout(timer);resolve(value);});
                    descendant.once('error', error => {clearTimeout(timer);reject(error);});
                });
                fs.writeFileSync(${JSON.stringify(runtimePid)}, JSON.stringify({pid:process.pid,descendantPid:info.pid,port:info.port}));
                process.on('SIGTERM', () => process.exit(0));
            ` : lifecycle ? `fs.writeFileSync(${JSON.stringify(runtimePid)}, JSON.stringify({pid:process.pid}));` : ''}
            let live = true;
            const pairing = () => globalThis[Symbol.for('mediflow.local-ui.pairing.v1')];
            installLocalUiWebNavigation(process, 'http://127.0.0.1:' + process.env.PORT, () => {});
            const server = http.createServer(async (_req, res) => {
                if (_req.url === '/fixture-pairing') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(pairing().snapshot())); return; }
                if (_req.url === '/fixture-decision') { let body = ''; for await (const part of _req) body += part;
                    const value = JSON.parse(body); const ok = pairing().decide(value.nonce, value.allow, {current:()=>live}, value.code);
                    res.end(JSON.stringify({ok})); return; }
                if (_req.url === '/fixture-lock') { live = false; pairing().snapshot(); res.end('{}'); return; }
                if (_req.url === '/fixture-env') { res.end(JSON.stringify(process.env)); return; }
                if (_req.url === '/api/system/network-overview?view=launcher') {
                    const token = fs.existsSync(process.env.MEDIFLOW_DATA_DIR + '/local-api-token') ? fs.readFileSync(process.env.MEDIFLOW_DATA_DIR + '/local-api-token', 'utf8').trim() : null;
                    if (!token || _req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end('{}'); return; }
                    const mode = fs.existsSync(process.env.MEDIFLOW_DATA_DIR + '/fixture-network-mode') ? fs.readFileSync(process.env.MEDIFLOW_DATA_DIR + '/fixture-network-mode', 'utf8').trim() : 'local-only';
                    res.setHeader('Content-Type', 'application/json');
                    const activityPath = process.env.MEDIFLOW_DATA_DIR + '/fixture-paired-activity';
                    const activity = fs.existsSync(activityPath) ? JSON.parse(fs.readFileSync(activityPath, 'utf8')) : { pairedClientCount: 0, lastContactAt: null };
                    res.end(JSON.stringify({ operatingMode: mode, ...activity })); return;
                }
                if (_req.url === '/fixture-voice') {
                    const endpoint = localVoiceEndpointFromEnv();
                    const status = endpoint ? await localVoiceClient(endpoint).status().catch(error => ({ error: error.code })) : null;
                    res.end(JSON.stringify({ url: endpoint?.url ?? null, available: status?.model === 'ready', status })); return;
                }
                if (${JSON.stringify(webIdentity)} && _req.url === '/api/plugin-local-ui/identity') {
                    let challenge = ''; for await (const part of _req) challenge += part;
                    const proof = ${JSON.stringify(webIdentity)} === 'invalid-delayed' ? '0'.repeat(64) : ownedWebIdentityProof(challenge);
                    process.stderr.write('FIXTURE_IDENTITY_PROOF\\n');
                    res.setHeader('Content-Length', '64');
                    if (${JSON.stringify(webIdentity)} === 'cold-identity') setTimeout(() => res.end(proof), 1250);
                    else if (${JSON.stringify(webIdentity)}.toString().endsWith('delayed')) setTimeout(() => res.end(proof), 100); else res.end(proof); return;
                }
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ ...${JSON.stringify(identity)}, fingerprint: 'synthetic' })); });
            if (${JSON.stringify(webIdentity)} === 'startup-gated') {
                process.stderr.write('FIXTURE_STARTUP_WAITING\\n');
                await new Promise(resolve => { const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(startupGate)})) { clearInterval(timer); resolve(); } }, 10); });
            }
            server.listen(Number(process.env.PORT), '127.0.0.1', () => {
                process.stderr.write('MEDIFLOW_HEADLESS_WEB_READY ' + JSON.stringify({ url: 'http://127.0.0.1:' + server.address().port }) + '\\n');
            });
            process.on('message', frame => { if (frame?.type !== 'mediflow-local-voice-endpoint') process.stderr.write('FIXTURE_NAVIGATION ' + JSON.stringify(frame) + '\\n'); });
            const closeRuntime = () => { server.close(); process.disconnect?.(); };
            process.on('SIGTERM', closeRuntime);
            ${lifecycle?.stopExitGate ? `
                const requestTimer = setInterval(async () => {
                    if (!fs.existsSync(${JSON.stringify(stopExitRequest)})) return;
                    const request = JSON.parse(fs.readFileSync(${JSON.stringify(stopExitRequest)}, 'utf8'));
                    if (request.pid !== process.pid || request.fixtureGeneration !== ${JSON.stringify(fixtureGeneration)}) throw new Error('FIXTURE_STOP_EXIT_SCOPE_DENIED');
                    clearInterval(requestTimer);
                    fs.appendFileSync(${JSON.stringify(observationFile)}, JSON.stringify({type:'child-stop-waiting',pid:process.pid,actualOS:process.platform,simulatedStopPlatform:${JSON.stringify(lifecycle.platform)},at:Date.now()})+'\\n');
                    await new Promise(resolve => { const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(stopExitGate)})) { clearInterval(timer); resolve(); } }, 10); });
                    closeRuntime();
                }, 10);
            ` : ''}
        }`);
    mkdirSync(path.join(source, 'node_modules/next/dist/bin'), { recursive: true });
    writeFileSync(path.join(source, 'node_modules/next/dist/bin/next'), readFileSync(path.join(source, 'scripts/source-runtime.mjs'), 'utf8').replace("endsWith('source-runtime.mjs')", "endsWith('next')"));
    const options = { home, env: { MEDIFLOW_DATA_DIR: data, XDG_CONFIG_HOME: path.join(home, 'config'), APPDATA: path.join(home, 'Roaming') } };
    const launcherStateSource = new URL('./launcher-state.mjs', import.meta.url).href;
    const setup = spawnSync(process.execPath, ['--input-type=module', '-e', `
        const { prepareLauncherState } = await import(${JSON.stringify(launcherStateSource)});
        console.log(JSON.stringify(prepareLauncherState(${JSON.stringify(source)}, ${JSON.stringify(options)})));`], { encoding: 'utf8' });
    assert.equal(setup.status, 0, setup.stderr);
    const stateFiles = JSON.parse(setup.stdout);
    atomicJson(stateFiles.preferencesFile, { schemaVersion: 1, choice: remembered });
    if (initialOwner) {
        mkdirSync(stateFiles.lockDirectory);
        atomicJson(path.join(stateFiles.lockDirectory, 'instance.json'), { checkoutPath: identity.checkoutPath, ...initialOwner });
    }
    let output = '';
    const port = await reservedNonEphemeralPort();
    const child = spawn(process.execPath, [...fixtureImportArguments(ownerLoader), ...(lifecycle && !lifecycle.job ? fixtureImportArguments(stopLoader) : []), path.join(source, 'scripts/mediflow.mjs'), ...(reuse ? ['--riusa'] : []), ...(args.includes('--scegli') ? [] : ['--senza-browser']), ...args], {
        env: { ...process.env, ...overrides, ...options.env, HOME: home, USERPROFILE: home, PORT: String(port) }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    const closed = Promise.all([once(child, 'exit'), once(child.stderr, 'close')]).then(([exit]) => exit);
    let resolveTerminal, terminalFailureObserved = false, cleanupTask = null, ownerRecorded = false, launcherClosed = false, drainTask = null;
    const terminal = new Promise(resolve => { resolveTerminal = resolve; });
    const observations = () => existsSync(observationFile) ? readFileSync(observationFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    const recordLauncher = (type, fields = {}) => appendFileSync(observationFile, JSON.stringify({ type, pid: child.pid, at: Date.now(), ...fields }) + '\n');
    const releaseStopExit = (phase = 'test') => {
        recordLauncher('stop-exit-released', { phase });
        writeFileSync(stopExitGate, 'owned fixture stop release');
    };
    {
        child.once('exit', (code, signal) => recordLauncher('launcher-exit', { code, signal }));
        child.stderr.once('close', () => recordLauncher('launcher-stderr-close'));
        closed.then(exit => { launcherClosed = true; resolveTerminal({ type: 'closed', exit }); });
    }
    child.stderr.on('data', chunk => {
        output += chunk;
        if (!ownerRecorded && output.includes('Avvio:')) {
            const file = launcherReceiptFile(stateFiles.lockDirectory);
            recordLauncher('launcher-owner', { receipt: JSON.parse(readFileSync(file)), generation: path.basename(path.dirname(file)) });
            ownerRecorded = true;
        }
        if (String(chunk).includes('Arresto non verificato. Proprietà conservata')) resolveTerminal({ type: 'stop-unconfirmed' });
    });
    const assertObservationHook = () => {
        const hooks = observations().filter(event => event.type === 'hook-active');
        assert.deepEqual(hooks.map(({ url, node, execPath }) => ({ url, node, execPath })),
            [{ url: pathToFileURL(path.join(source, 'scripts/mediflow.mjs')).href, node: process.version, execPath: process.execPath }], output);
    };
    const waitForTerminal = async () => {
        let result;
        try { result = await waitForFixtureClose(terminal, 10_000); }
        catch (error) { result = { type: 'terminal-deadline', message: error.message }; }
        assertObservationHook();
        if (result.type === 'closed') return result.exit;
        terminalFailureObserved = true;
        assert.equal(child.exitCode, null, output); assert.equal(child.signalCode, null, output);
        const current = claimLauncher(stateFiles.lockDirectory, { checkoutPath: source + path.sep }, { reuseLive: true });
        try { assert.equal(current.claimed, false); assert.equal(current.receipt.pid, child.pid); }
        finally { if (current.claimed) releaseLauncher(current); }
        recordLauncher('owner-preserved', { ownerHeld: true, newClaimDenied: true });
        const diagnostic = { result, ownerHeld: true, newClaimDenied: true, observations: observations(), output };
        t.diagnostic(JSON.stringify(diagnostic));
        throw Object.assign(new Error('MEDIFLOW_FIXTURE_TERMINAL_UNCONFIRMED ' + JSON.stringify(diagnostic)), { code: 'MEDIFLOW_FIXTURE_TERMINAL_UNCONFIRMED' });
    };
    const quiescent = new Set();
    const attestQuiescence = () => {
        assertObservationHook();
        const events = observations(), created = events.filter(event => event.type === 'child-created');
        for (const { pid, generation, pgid } of created) {
            for (const type of ['child-exit', 'child-stderr-close']) assert.ok(events.some(event => event.type === type && event.pid === pid && event.generation === generation), JSON.stringify({type,pid,generation,events}));
            if (pgid !== null) {
                assert.throws(() => process.kill(-pgid, 0), { code: 'ESRCH' }, 'Owned fixture group still exists');
                if (!quiescent.has(generation)) recordLauncher('cleanup-group-absent', { pid, generation, pgid });
                quiescent.add(generation);
            }
        }
        for (const descendant of events.filter(event => event.type === 'descendant-created')) {
            assert.ok(created.some(event => event.pid === descendant.parentPid), 'Descendant has no registered owned parent');
            assert.throws(() => process.kill(descendant.pid, 0), { code: 'ESRCH' });
            if (!quiescent.has(descendant.generation)) recordLauncher('cleanup-descendant-absent', { pid: descendant.pid, generation: descendant.generation });
            quiescent.add(descendant.generation);
        }
    };
    const postStop = async phase => {
        const owner = observations().find(event => event.type === 'launcher-owner');
        assert.equal(owner?.receipt.pid, child.pid, 'Owned chooser identity missing');
        const endpoint = new URL('stop', owner.receipt.choiceUrl);
        const response = await fetch(endpoint, { method: 'POST', headers: { Origin: endpoint.origin, 'Content-Type': 'application/json' },
            body: '{}', signal: AbortSignal.timeout(1000) });
        recordLauncher('chooser-stop', { phase, status: response.status });
        assert.equal(response.status, 200);
        await response.text();
    };
    const drain = () => drainTask ||= (async () => {
        const request = { fixtureGeneration, requestId: crypto.randomUUID(), pid: child.pid };
        recordLauncher('control-request', request);
        atomicJson(controlRequest, request);
        const deadline = Date.now() + 5000;
        for (;;) {
            if (existsSync(controlReply)) {
                const result = JSON.parse(readFileSync(controlReply, 'utf8'));
                assert.equal(result.fixtureGeneration, fixtureGeneration, 'FIXTURE_CONTROL_REPLY_MISMATCH');
                assert.equal(result.requestId, request.requestId, 'FIXTURE_CONTROL_REPLY_MISMATCH');
                assert.equal(result.pid, child.pid, 'FIXTURE_CONTROL_REPLY_MISMATCH');
                if (result.error) throw Object.assign(new Error(result.error.message), { code: result.error.code });
                recordLauncher('control-acknowledged', { requestId: request.requestId });
                return;
            }
            if (launcherClosed) { recordLauncher('control-closed-before-reply', { requestId: request.requestId }); return; }
            assert.ok(Date.now() < deadline, 'FIXTURE_CONTROL_REPLY_TIMEOUT');
            await new Promise(resolve => setTimeout(resolve, 10));
        }
    })();
    const cleanup = () => cleanupTask ||= (async () => {
        const failures = [];
        if (lifecycle?.stopExitGate) releaseStopExit('cleanup');
        try {
            if (!terminalFailureObserved && child.exitCode === null && child.signalCode === null) {
                await postStop('shutdown');
                await waitForTerminal();
            }
        } catch (error) {
            failures.push(error);
            if (!terminalFailureObserved && child.exitCode === null && child.signalCode === null) {
                try { await waitForTerminal(); } catch (terminalError) { failures.push(terminalError); }
            }
        }
        if (child.exitCode === null && child.signalCode === null) {
            try { await drain(); }
            catch (error) { failures.push(error); recordLauncher('control-failed', { code: error.code, message: error.message }); }
        }
        try {
            attestQuiescence();
            const stopFailures = output.split('Arresto non verificato').length;
            if (child.exitCode === null && child.signalCode === null) {
                await postStop('cleanup');
                if (terminalFailureObserved && (process.platform === 'win32' || process.env.MEDIFLOW_FIXTURE_STOP_DENY_PLATFORM === 'win32' || lifecycle?.platform === 'win32')) {
                    await until(() => output.split('Arresto non verificato').length > stopFailures);
                    failures.push(new Error('Fixture launcher cleanup required termination after unconfirmed Windows shutdown.'));
                    recordLauncher('fixture-owner-stop', { productStopConfirmed: false });
                    child.kill('SIGKILL');
                }
            }
            await waitForFixtureClose(closed);
            attestQuiescence();
        } catch (error) {
            failures.push(error);
            recordLauncher('cleanup-unconfirmed', { message: error.message, observations: observations() });
            if (child.connected) child.disconnect();
            child.stderr.unref(); child.unref();
        }
        const events = observations(), cleanupConfirmed = !events.some(event => event.type === 'cleanup-unconfirmed');
        const receipt = { directory, launcher: child.pid, observations: events, cleanupConfirmed };
        if (process.env.MEDIFLOW_FIXTURE_OBSERVATION_AUDIT) appendFileSync(process.env.MEDIFLOW_FIXTURE_OBSERVATION_AUDIT, JSON.stringify(receipt) + '\n');
        t.diagnostic(JSON.stringify(receipt));
        if (cleanupConfirmed) try { rmSync(directory, { recursive: true, force: true }); } catch (error) { failures.push(error); }
        if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('\n'));
    })();
    registerOrdinaryFixtureCleanup(t, cleanup);
    const until = async (predicate, timeoutMs = 10_000) => {
        const deadline = Date.now() + timeoutMs;
        while (!predicate()) {
            assert.equal(child.exitCode, null, output);
            if (Date.now() > deadline) assert.fail(output);
            await new Promise(resolve => setTimeout(resolve, 10));
        }
    };
    return { source, data, stateFiles, child, closed, until, waitForTerminal, observations, cleanup, stopControl, stopTrace, runtimePid, releaseStopExit, releaseStartup: () => writeFileSync(startupGate,'owned fixture startup'), requestGroupCleanup: () => writeFileSync(groupCleanup,'owned fixture cleanup'), environment: { ...process.env, ...overrides, ...options.env, HOME: home, USERPROFILE: home }, expected: { dataDir: data, sourceFingerprint: identity.sourceFingerprint }, output: () => output };
}


for (const scenario of ['signal','chooser','error','switch','probe-EPERM','probe-EIO','group-no-exit']) {
    test(`POSIX owned group stays claimed until its descendant is terminal: ${scenario}`, {timeout:15000,skip:process.platform === 'win32'}, async t => {
        const failure = scenario === 'switch' ? 'probe-EPERM' : scenario.startsWith('probe-') || scenario === 'group-no-exit' ? scenario : null;
        const f = await ordinaryLauncherFixture(t,'web',['--scelta','web'],true,scenario !== 'error',{},null,{platform:process.platform,group:true,failure});
        if (scenario !== 'error') await f.until(() => f.output().includes('Pronto:'));
        else await f.until(() => existsSync(f.stopTrace));
        const receiptFile = launcherReceiptFile(f.stateFiles.lockDirectory), receipt = JSON.parse(readFileSync(receiptFile));
        const stop = async () => {
            const endpoint = new URL('stop',receipt.choiceUrl);
            const response = await fetch(endpoint,{method:'POST',headers:{Origin:endpoint.origin,'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(1000)});
            assert.equal(response.status,200); await response.text();
        };
        if (scenario === 'signal') f.child.kill('SIGTERM');
        else if (scenario === 'switch') {
            const endpoint = new URL('choose',receipt.choiceUrl);
            const response = await fetch(endpoint,{method:'POST',headers:{Origin:endpoint.origin,'Content-Type':'application/json'},body:JSON.stringify({choice:'agenti'}),signal:AbortSignal.timeout(1000)});
            assert.equal(response.status,202); await response.text();
        } else if (scenario !== 'error') await stop();
        await f.until(() => existsSync(f.stopTrace));
        const {pid,descendantPid,port} = JSON.parse(readFileSync(f.runtimePid));
        await f.until(() => {
            try { process.kill(pid, 0); return false; }
            catch (error) { if (error.code === 'ESRCH') return true; throw error; }
        });
        assert.throws(() => process.kill(pid,0),{code:'ESRCH'},'Leader should already be terminal');
        process.kill(descendantPid,0); process.kill(-pid,0);
        assert.equal(await (await fetch('http://127.0.0.1:'+port,{signal:AbortSignal.timeout(1000)})).text(),'owned-descendant-alive');
        const assertHeld = () => {
            const candidate = claimLauncher(f.stateFiles.lockDirectory,{checkoutPath:f.source+path.sep},{reuseLive:true});
            try { assert.equal(candidate.claimed,false,'A second writer acquired while a descendant is alive'); }
            finally { if(candidate.claimed) releaseLauncher(candidate); }
            assert.equal(candidate.receipt.pid,f.child.pid);
            assert.equal(JSON.parse(readFileSync(receiptFile)).pid,f.child.pid);
            assert.equal(f.child.exitCode,null,f.output()); assert.equal(f.child.signalCode,null,f.output());
            assert.doesNotMatch(f.output(),/unhandled|MediFlow arrestato\./iu);
        };
        assertHeld();
        await f.until(() => f.output().includes('Arresto non verificato'));
        assertHeld();
        const trace = readFileSync(f.stopTrace,'utf8');
        assert.deepEqual(trace.trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.signal !== 0).map(entry => entry.signal),['SIGTERM']);
        const retryAndAssertHeld = async () => {
            const errors = f.output().split('Arresto non verificato').length;
            await stop();
            await f.until(() => f.output().split('Arresto non verificato').length > errors);
            assertHeld(); process.kill(descendantPid,0);
            assert.equal(readFileSync(f.stopTrace,'utf8'),trace,'An explicit retry signalled the ambiguous group');
        };
        await retryAndAssertHeld();
        atomicJson(f.stopControl,{platform:process.platform,group:true,failure:null});
        await retryAndAssertHeld();
        assert.match(f.output().split('FIXTURE_STOP_CAUSE ').at(-1),/^undefined Continuità/u);
        assert.equal(await (await fetch('http://127.0.0.1:'+port,{signal:AbortSignal.timeout(1000)})).text(),'owned-descendant-alive');
        f.requestGroupCleanup();
        const deadline = Date.now() + 2000;
        for (const target of [descendantPid,-pid]) for (;;) {
            try { process.kill(target,0); }
            catch(error) { if(error.code === 'ESRCH') break; if(error.code !== 'EPERM') throw error; }
            assert.ok(Date.now() < deadline,'Owned fixture quiescence was not confirmed');
            await new Promise(resolve => setTimeout(resolve,10));
        }
        assertHeld();
        await stop(); await waitForFixtureClose(f.closed);
        assert.throws(() => process.kill(-pid,0),{code:'ESRCH'});
        assert.throws(() => process.kill(descendantPid,0),{code:'ESRCH'});
        await assert.rejects(fetch('http://127.0.0.1:'+port,{signal:AbortSignal.timeout(1000)}));
        assert.equal(existsSync(path.join(f.stateFiles.lockDirectory,'active')),false);
        const successor = claimLauncher(f.stateFiles.lockDirectory,{checkoutPath:f.source+path.sep});
        try {
            assert.equal(successor.claimed,true);
            const finalTrace = readFileSync(f.stopTrace,'utf8');
            assert.deepEqual(finalTrace.trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.signal !== 0).map(entry => entry.signal),['SIGTERM']);
            assert.notEqual(f.child.exitCode, null, 'The launcher must be terminal before its successor claims');
            assert.equal(readFileSync(f.stopTrace,'utf8'),finalTrace,'The terminal launcher observed or signalled the retired group');
            assert.equal(JSON.parse(readFileSync(successor.receiptFile)).pid,process.pid);
            process.kill(process.pid,0);
            t.diagnostic(JSON.stringify({scenario,leader:pid,descendant:descendantPid,groupAbsent:true,successor:process.pid,lateSignals:false}));
        } finally { releaseLauncher(successor); }
    });
}

for (const simulatedStopPlatform of ['win32', 'linux']) for (const failure of simulatedStopPlatform === 'win32' ? ['error', 'status', 'no-exit'] : ['error', 'no-exit']) {
    for (const trigger of ['signal', 'chooser', 'error', 'switch']) test(`unconfirmed ${simulatedStopPlatform} ${failure} stop via ${trigger} retains the live owner`, { timeout: 15000 }, async t => {
        const actualOS = process.platform;
        const stopExitGate = simulatedStopPlatform === 'win32' && failure === 'no-exit' && trigger === 'chooser';
        const f = await ordinaryLauncherFixture(t, 'web', ['--scelta', 'web'], true, trigger !== 'error', {}, null, {platform:simulatedStopPlatform,failure,stopExitGate});
        if (trigger !== 'error') await f.until(() => f.output().includes('Pronto:'));
        else await f.until(() => existsSync(f.stopTrace));
        const file = launcherReceiptFile(f.stateFiles.lockDirectory), receipt = JSON.parse(readFileSync(file));
        const stop = async () => {
            const endpoint = new URL('stop', receipt.choiceUrl);
            const response = await fetch(endpoint, {method:'POST',headers:{Origin:endpoint.origin,'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(1000)});
            assert.equal(response.status,200); await response.text();
        };
        if (trigger === 'signal') {
            if (actualOS === 'win32') f.child.send({type:'fixture-signal'});
            else f.child.kill('SIGTERM');
        } else if (trigger === 'chooser') await stop();
        else if (trigger === 'switch') {
            const endpoint = new URL('choose',receipt.choiceUrl);
            const response = await fetch(endpoint,{method:'POST',headers:{Origin:endpoint.origin,'Content-Type':'application/json'},body:JSON.stringify({choice:'agenti'}),signal:AbortSignal.timeout(1000)});
            assert.equal(response.status,202); await response.text();
        }
        await f.until(() => existsSync(f.stopTrace));
        await f.until(() => f.output().includes('Arresto non verificato'));
        const pid = JSON.parse(readFileSync(f.runtimePid)).pid;
        process.kill(pid,0);
        const current = claimLauncher(f.stateFiles.lockDirectory,{checkoutPath:f.source+path.sep},{reuseLive:true});
        t.diagnostic(JSON.stringify({actualOS,simulatedStopPlatform,failure,trigger,runtimeAlive:pid,launcher:f.child.pid,claimed:current.claimed}));
        try { assert.equal(current.claimed,false,'A second writer acquired while the owned runtime is alive'); }
        finally { if (current.claimed) releaseLauncher(current); }
        assert.equal(current.receipt.pid,f.child.pid);
        await f.until(() => f.output().includes('Arresto non verificato'));
        assert.equal(f.child.exitCode,null,f.output()); assert.equal(f.child.signalCode,null,f.output());
        assert.equal(JSON.parse(readFileSync(file)).pid,f.child.pid);
        assert.doesNotMatch(f.output(),/unhandled|MediFlow arrestato\./iu);
        const activations = f.output().split('\n').filter(line=>line.startsWith('FIXTURE_STOP_PLATFORM '))
            .map(line=>JSON.parse(line.slice('FIXTURE_STOP_PLATFORM '.length)));
        assert.deepEqual(activations,[{actualOS,simulatedStopPlatform,url:pathToFileURL(path.join(f.source,'scripts/mediflow.mjs')).href}],f.output());
        const frames = f.output().split('\n').filter(line=>line.startsWith('FIXTURE_NAVIGATION '))
            .map(line=>JSON.parse(line.slice('FIXTURE_NAVIGATION '.length)));
        assert.deepEqual(frames,[],f.output());
        const trace = readFileSync(f.stopTrace,'utf8').trim().split('\n').map(line=>JSON.parse(line));
        assert.deepEqual(trace.map(({signal})=>signal),simulatedStopPlatform === 'win32' ? ['taskkill'] : failure === 'error' ? ['SIGTERM'] : ['SIGTERM','SIGKILL']);
        for (const entry of trace) { assert.equal(entry.pid,pid); assert.equal(entry.failure,failure); }
        const causes = f.output().split('\n').filter(line=>line.startsWith('FIXTURE_STOP_CAUSE '));
        const expectedCause = failure === 'error' ? 'EPERM SYNTHETIC_STOP_EPERM'
            : failure === 'status' ? 'undefined taskkill: 1'
                : simulatedStopPlatform === 'win32' ? 'undefined Exit del processo posseduto non osservato.'
                    : 'undefined Exit del processo posseduto o scomparsa del gruppo non osservato.';
        assert.deepEqual(causes,['FIXTURE_STOP_CAUSE '+expectedCause],f.output());
        t.diagnostic(JSON.stringify({actualOS,simulatedStopPlatform,failure,trigger,activations,frames,trace,causes}));
        atomicJson(f.stopControl,{platform:simulatedStopPlatform,failure:null});
        try {
            await stop();
            if (stopExitGate) {
                await f.until(() => f.observations().some(event => ['child-stop-waiting', 'child-exit'].includes(event.type)));
                const waiting = f.observations().find(event => event.type === 'child-stop-waiting');
                assert.ok(waiting, 'Original child exited before the portable barrier was reached');
                assert.deepEqual({pid:waiting.pid,actualOS:waiting.actualOS,simulatedStopPlatform:waiting.simulatedStopPlatform}, {pid,actualOS,simulatedStopPlatform});
                const request = f.observations().find(event => event.type === 'stop-exit-request');
                assert.equal(request?.pid, pid); assert.equal(request.status, 0);
                await new Promise(resolve => setTimeout(resolve, 120));
                assert.equal(f.observations().some(event => event.type === 'child-exit'), false, 'Original child exited before release');
                assert.equal(f.observations().filter(event => event.type === 'stop-result').length, 1, 'The positive stop inherited the synthetic negative deadline');
                process.kill(pid, 0);
                assert.deepEqual(JSON.parse(readFileSync(file)), receipt);
                assert.equal(f.observations().some(event => event.type === 'stop-exit-released'), false);
                const pending = claimLauncher(f.stateFiles.lockDirectory,{checkoutPath:f.source+path.sep},{reuseLive:true});
                try { assert.equal(pending.claimed,false); assert.deepEqual(pending.receipt,receipt); }
                finally { if (pending.claimed) releaseLauncher(pending); }
            }
        } finally { if (stopExitGate) f.releaseStopExit(); }
        await waitForFixtureClose(f.closed);
        if (stopExitGate) {
            const events = f.observations(), released = events.findIndex(event => event.type === 'stop-exit-released');
            const exited = events.findIndex(event => event.type === 'child-exit' && event.pid === pid);
            const confirmed = events.findIndex(event => event.type === 'stop-result' && event.windowsTreeStopped && event.originalExitObserved);
            assert.ok(released >= 0 && exited > released && confirmed > exited, JSON.stringify(events));
            assert.equal(events[exited].code, 0); assert.equal(events[exited].signal, null);
            assert.deepEqual(readFileSync(f.stopTrace,'utf8').trim().split('\n').map(line => JSON.parse(line)), [...trace, {pid,signal:'taskkill',failure:null}]);
            assert.doesNotMatch(f.output(), /FIXTURE_NAVIGATION/u);
        }
        assert.equal(existsSync(path.join(f.stateFiles.lockDirectory,'active')),false);
        const successor = claimLauncher(f.stateFiles.lockDirectory,{checkoutPath:f.source+path.sep});
        try {
            assert.equal(successor.claimed,true);
            const finalTrace = readFileSync(f.stopTrace);
            await new Promise(resolve=>setTimeout(resolve,100));
            assert.deepEqual(readFileSync(f.stopTrace),finalTrace,'A late timer signalled the retired runtime');
            assert.equal(JSON.parse(readFileSync(successor.receiptFile)).pid,process.pid);
        } finally { releaseLauncher(successor); }
    });
}

for (const profile of ['web', 'agenti', 'sviluppo']) test(`Windows OS tree stop closes the original ${profile} generation`, async t => {
    const f = await ordinaryLauncherFixture(t, profile, ['--scelta', profile], true, true, {}, null, {platform:'win32',failure:null});
    await f.until(() => f.output().includes('Pronto:'));
    const receiptFile = launcherReceiptFile(f.stateFiles.lockDirectory), receipt = JSON.parse(readFileSync(receiptFile));
    const endpoint = new URL('stop', receipt.choiceUrl);
    const response = await fetch(endpoint,{method:'POST',headers:{Origin:endpoint.origin,'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(1000)});
    assert.equal(response.status,200);await response.text();
    await f.waitForTerminal();assert.equal(f.child.exitCode,0,f.output());
    assert.equal(existsSync(receiptFile),false,'The stopped generation was not retired');
    assert.doesNotMatch(f.output(),/FIXTURE_NAVIGATION/u);
    const created=f.observations().filter(event=>event.type==='child-created');assert.equal(created.length,1);
    const trace=readFileSync(f.stopTrace,'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(trace,[{pid:created[0].pid,signal:'taskkill',failure:null}]);
    const successor=claimLauncher(f.stateFiles.lockDirectory,{checkoutPath:f.source+path.sep});
    try {assert.equal(successor.claimed,true);await new Promise(resolve=>setTimeout(resolve,100));assert.equal(JSON.parse(readFileSync(successor.receiptFile)).pid,process.pid);assert.equal(readFileSync(f.stopTrace,'utf8').trim().split('\n').length,1);}
    finally {releaseLauncher(successor);}
    t.diagnostic(JSON.stringify({profile,actualOS:process.platform,simulatedStopPlatform:'win32',trace,generationRetired:true,newClaim:true}));
});

test('Windows failed tree command cannot release owner after independent original exit', async t => {
    const teardown=[];
    const context={after:cleanup=>teardown.push(cleanup),diagnostic:value=>t.diagnostic(value)};
    const f=await ordinaryLauncherFixture(context,'web',['--scelta','web'],true,true,{},null,{platform:'win32',failure:'status-exit'});
    t.after(async()=>{
        await assert.rejects(teardown[0](),/Fixture launcher cleanup required termination after unconfirmed Windows shutdown/u);
        assert.equal(f.child.signalCode,'SIGKILL','The controlled negative did not drain its original launcher');
    });
    await f.until(()=>f.output().includes('Pronto:'));
    const file=launcherReceiptFile(f.stateFiles.lockDirectory),receipt=JSON.parse(readFileSync(file));
    const endpoint=new URL('stop',receipt.choiceUrl);
    const response=await fetch(endpoint,{method:'POST',headers:{Origin:endpoint.origin,'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(1000)});
    assert.equal(response.status,200);await response.text();
    await assert.rejects(f.waitForTerminal(),error=>error.code==='MEDIFLOW_FIXTURE_TERMINAL_UNCONFIRMED');
    await f.until(()=>f.observations().some(event=>event.type==='child-exit'));
    const held=claimLauncher(f.stateFiles.lockDirectory,{checkoutPath:f.source+path.sep},{reuseLive:true});
    try {assert.equal(held.claimed,false);assert.deepEqual(JSON.parse(readFileSync(file)),receipt);}
    finally {if(held.claimed)releaseLauncher(held);}
    const trace=readFileSync(f.stopTrace,'utf8');await new Promise(resolve=>setTimeout(resolve,100));assert.equal(readFileSync(f.stopTrace,'utf8'),trace);
    assert.doesNotMatch(f.output(),/FIXTURE_NAVIGATION/u);
});

for (const smokePlatform of new Set([process.platform, 'win32']))
for (const scenario of ['stop-timeout','readiness-error','exit']) test(`CI smoke preserves an unconfirmed runtime and its fixture: ${scenario} (${smokePlatform})`, t => {
    const directory = realpathSync.native(mkdtempSync(path.join(tmpdir(),'mediflow-smoke-stop-contract-')));
    t.after(()=>rmSync(directory,{recursive:true,force:true}));
    const fixture = path.join(directory,'fixture'), trace = path.join(directory,'result.json'); mkdirSync(fixture);
    const result = spawnSync(process.execPath,['--input-type=module','-e',`
        import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {EventEmitter} from 'node:events';
        import {registerHooks,syncBuiltinESMExports} from 'node:module';
        const actualOS=process.platform,platform=${JSON.stringify(smokePlatform)},scenario=${JSON.stringify(scenario)},fixture=${JSON.stringify(fixture)};
        const windows=platform==='win32',lock=path.join(fixture,'lock'),data=path.join(fixture,'archive');
        const events={forced:0,removed:0,unhandled:[],error:null,phases:[],starts:0};let live=false,primary,committed=null;
        const remove=fs.rmSync;fs.mkdtempSync=()=>fixture;
        fs.rmSync=(file,...args)=>{if(file===fixture){events.removed++;return;}return remove(file,...args);};
        syncBuiltinESMExports();
        process.on('unhandledRejection',error=>events.unhandled.push(error.message));
        Object.defineProperty(process,'platform',{value:platform});
        globalThis.fetch=async url=>{
            const pathname=new URL(url).pathname;
            if(pathname==='/'){assert.equal(live,false);throw new TypeError('synthetic stopped web');}
            if(pathname.endsWith('/state')){events.phases.push('ready-'+events.starts);return {json:async()=>({ready:true})};}
            if(pathname.endsWith('/go')){events.phases.push('go');return {status:303,headers:{get:()=> 'http://127.0.0.1:3000'}};}
            if(pathname==='/api/auth/check'){events.phases.push('health-'+events.starts);return {status:200,json:async()=>({db:{state:'ready'}})};}
            if(pathname.endsWith('/stop')){
                events.phases.push('stop-'+events.starts);
                if(scenario==='exit')queueMicrotask(()=>{live=false;if(windows)remove(primary.generation,{recursive:true});primary.exitCode=0;primary.emit('exit',0);primary.stderr.emit('close');});
                return {status:200,text:async()=> 'stopping'};
            }
            throw new Error('Unexpected fixture request '+pathname);
        };
        globalThis[Symbol.for('smoke-probe')]=async()=>{
            if(scenario==='readiness-error'){events.phases.push('readiness-error');throw new Error('SYNTHETIC_READINESS_FAILURE');}
            return {ok:live};
        };
        globalThis[Symbol.for('smoke-spawn')]=(_executable,argv,options)=>{
            assert.equal(options.env.MEDIFLOW_DATA_DIR,data);assert.equal(options.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY,'1');
            assert.equal(argv.includes('--import'),windows);
            if(options.stdio==='pipe'){
                events.phases.push('reuse');const second=new EventEmitter();second.stderr=new EventEmitter();
                queueMicrotask(()=>{second.stderr.emit('data','già attivo');second.emit('exit',0);second.stderr.emit('close');});return second;
            }
            events.starts++;live=true;events.phases.push('start-'+events.starts);
            primary=Object.assign(new EventEmitter(),{pid:424242+events.starts,exitCode:null,signalCode:null,stderr:new EventEmitter()});
            if(windows){primary.generation=path.join(lock,'active','owner-'+String(events.starts).padStart(32,'0'));fs.mkdirSync(primary.generation,{recursive:true});fs.writeFileSync(path.join(primary.generation,'instance.json'),JSON.stringify({pid:primary.pid}));}
            queueMicrotask(()=>primary.stderr.emit('data','Avvio: http://127.0.0.1:3001/'+ 'a'.repeat(48) +'/'));return primary;
        };
        globalThis[Symbol.for('smoke-force')]=async()=>{events.forced++;throw new Error('SYNTHETIC_FORCED_STOP_FAILURE');};
        globalThis[Symbol.for('smoke-bootstrap')]=()=>{events.phases.push('bootstrap');return 'synthetic OS command';};
        globalThis[Symbol.for('smoke-archive')]=(directory,token,write)=>{
            assert.equal(directory,data);if(write){assert.equal(committed,null);committed=token;events.phases.push('commit');}
            else {assert.equal(token,committed);events.phases.push('integrity-'+events.starts);}
        };
        globalThis[Symbol.for('smoke-tree')]=async()=>{assert.equal(live,false);events.phases.push('tree-rollback');};
        registerHooks({load(url,context,next){
            if(url==='node:child_process')return {format:'module',shortCircuit:true,source:'export const spawn=globalThis[Symbol.for("smoke-spawn")];export default {spawn,spawnSync(){throw new Error("Unexpected real system command");}};'};
            if(url===${JSON.stringify(new URL('./launcher-helpers.mjs',import.meta.url).href)})return {format:'module',shortCircuit:true,source:'export const readProductIdentity=()=>({sourceFingerprint:"synthetic"});export const probeRunningInstance=globalThis[Symbol.for("smoke-probe")];'};
            if(url===${JSON.stringify(new URL('./mediflow.mjs',import.meta.url).href)})return {format:'module',shortCircuit:true,source:'export const stopOwnedChild=globalThis[Symbol.for("smoke-force")];'};
            if(url===${JSON.stringify(new URL('./windows-system-command.mjs',import.meta.url).href)})return {format:'module',shortCircuit:true,source:'export const initializeWindowsSystemCommand=globalThis[Symbol.for("smoke-bootstrap")];export const windowsTaskkillCommand=()=>{throw new Error("Unexpected stop discovery");};'};
            if(url===${JSON.stringify(new URL('./launcher-state.mjs',import.meta.url).href)})return {format:'module',shortCircuit:true,source:'export const prepareLauncherState=()=>({lockDirectory:'+JSON.stringify(lock)+'});'};
            if(url===${JSON.stringify(new URL('./windows-stop-integrity-smoke.mjs',import.meta.url).href)})return {format:'module',shortCircuit:true,source:'export const committedArchiveProbe=globalThis[Symbol.for("smoke-archive")];export const windowsTransactionTreeProbe=globalThis[Symbol.for("smoke-tree")];'};
            const result=next(url,context);
            if(url===${JSON.stringify(new URL('./windows-launcher-bootstrap/observe-command.mjs',import.meta.url).href)})events.phases.push('observer');
            if(url===${JSON.stringify(new URL('./ci-start-smoke.mjs',import.meta.url).href)})result.source=String(result.source).replaceAll('15000','60').replaceAll('8000','60').replaceAll('1000','60');
            return result;
        }});
        const hold=setInterval(()=>{},1000);
        const save=()=>fs.writeFileSync(${JSON.stringify(trace)},JSON.stringify({...events,live,actualOS,platform}));
        const watchdog=setTimeout(()=>{save();process.exit(42);},500);
        try{await import(${JSON.stringify(new URL('./ci-start-smoke.mjs',import.meta.url).href)});}
        catch(error){events.error=error.message;process.exitCode=1;}
        finally{clearTimeout(watchdog);clearInterval(hold);save();}
    `],{env:{...process.env,PORT:'3000'},encoding:'utf8',timeout:2000});
    const observed = JSON.parse(readFileSync(trace));
    t.diagnostic(JSON.stringify({scenario,...observed,simulatedDependencies:['child_process','fetch','identity probe','OS bootstrap','launcher state','archive and tree probes'],realConsumers:smokePlatform==='win32'?['ci-start-smoke','observe-command']:['ci-start-smoke'],fixtureDeadlineMs:60}));
    assert.equal(result.status,scenario === 'exit' ? 0 : 1,result.stderr);
    assert.deepEqual(observed.unhandled,[]); assert.equal(observed.forced,0);
    assert.equal(observed.removed,scenario === 'exit' ? 1 : 0);
    assert.equal(observed.live,scenario !== 'exit');
    const windows=smokePlatform==='win32',prefix=windows?['bootstrap','observer']:[];
    const ready=['start-1','ready-1','go','reuse',...(windows?['health-1','commit']:[])];
    const phases=scenario==='readiness-error'?['start-1','readiness-error','stop-1']:[...ready,'stop-1'];
    if(scenario==='exit'&&windows)phases.push('integrity-1','start-2','ready-2','health-2','integrity-2','stop-2','tree-rollback');
    assert.deepEqual(observed.phases,[...prefix,...phases]);
    assert.equal(observed.starts,scenario==='exit'&&windows?2:1);
    if (scenario === 'readiness-error') assert.equal(observed.error,'SYNTHETIC_READINESS_FAILURE');
    if (scenario === 'stop-timeout') assert.match(observed.error,/arresto.*non verificato/iu);
});

for (const outcome of ['success', 'stop-unconfirmed']) test(`Windows CI smoke requires restart and split archive evidence: ${outcome}`, t => {
    const directory=realpathSync(mkdtempSync(path.join(tmpdir(),'mf-win-smoke-~')));
    t.after(()=>rmSync(directory,{recursive:true,force:true}));
    const result=spawnSync(process.execPath,['--input-type=module','-e',`
        import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {EventEmitter} from 'node:events';
        import {registerHooks,syncBuiltinESMExports} from 'node:module';
        const root=${JSON.stringify(directory)},fixture=path.join(root,'fixture'),lock=path.join(root,'lock');fs.mkdirSync(fixture);fs.mkdirSync(path.join(lock,'active'),{recursive:true});
        const events=[];let primary,live=false,starts=0,committed=null,removed=0;
        const remove=fs.rmSync;fs.mkdtempSync=()=>fixture;
        fs.rmSync=(file,...args)=>{if(file===fixture){removed++;return;}return remove(file,...args);};syncBuiltinESMExports();
        Object.defineProperty(process,'platform',{value:'win32'});
        globalThis[Symbol.for('win-smoke-spawn')]=(_executable,argv,options)=>{
            assert.equal(options.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY,'1');assert.equal(options.env.MEDIFLOW_DATA_DIR,path.join(fixture,'archive'));
            if(options.stdio==='pipe'){
                const reuse=new EventEmitter();reuse.stderr=new EventEmitter();queueMicrotask(()=>{reuse.stderr.emit('data','già attivo');reuse.emit('exit',0);reuse.stderr.emit('close');});return reuse;
            }
            starts++;live=true;primary=Object.assign(new EventEmitter(),{pid:424260+starts,exitCode:null,signalCode:null,stderr:new EventEmitter()});
            const generation='owner-'+String(starts).padStart(32,'0');const target=path.join(lock,'active',generation);fs.mkdirSync(target);
            fs.writeFileSync(path.join(target,'instance.json'),JSON.stringify({pid:primary.pid}));primary.generation=target;
            queueMicrotask(()=>primary.stderr.emit('data','Avvio: http://127.0.0.1:3001/'+ 'a'.repeat(48) +'/'));events.push('start-'+starts);return primary;
        };
        globalThis[Symbol.for('win-smoke-probe')]=async()=>({ok:live});
        globalThis[Symbol.for('win-smoke-archive')]=(data,token,write)=>{
            assert.equal(data,path.join(fixture,'archive'));if(write){assert.equal(committed,null);committed=token;events.push('commit');}
            else {assert.equal(token,committed);events.push('integrity-'+starts);}
        };
        globalThis[Symbol.for('win-smoke-tree')]=async()=>{assert.equal(live,false);events.push('separate-tree-rollback');};
        globalThis.fetch=async url=>{
            const endpoint=new URL(url);
            if(endpoint.pathname==='/'){if(live)return {status:200};throw new TypeError('synthetic web offline');}
            if(endpoint.pathname.endsWith('/state'))return {json:async()=>({ready:true})};
            if(endpoint.pathname.endsWith('/go'))return {status:303,headers:{get:()=> 'http://127.0.0.1:3000'}};
            if(endpoint.pathname==='/api/auth/check')return {status:200,json:async()=>({db:{state:'ready'}})};
            if(endpoint.pathname.endsWith('/stop')){
                events.push('stop-'+starts);
                if(${JSON.stringify(outcome)}==='success')queueMicrotask(()=>{live=false;remove(primary.generation,{recursive:true});primary.exitCode=0;primary.emit('exit',0);primary.stderr.emit('close');});
                return {status:200};
            }
            throw new Error('unexpected smoke endpoint');
        };
        registerHooks({load(url,context,next){
            if(url==='node:child_process')return {format:'module',shortCircuit:true,source:'export const spawn=globalThis[Symbol.for("win-smoke-spawn")];'};
            if(url===${JSON.stringify(new URL('./launcher-helpers.mjs',import.meta.url).href)})return {format:'module',shortCircuit:true,source:'export const readProductIdentity=()=>({sourceFingerprint:"synthetic"});export const probeRunningInstance=globalThis[Symbol.for("win-smoke-probe")];'};
            if(url===${JSON.stringify(new URL('./launcher-state.mjs',import.meta.url).href)})return {format:'module',shortCircuit:true,source:'export const prepareLauncherState=()=>({lockDirectory:'+JSON.stringify(lock)+'});'};
            if(url===${JSON.stringify(new URL('./windows-system-command.mjs',import.meta.url).href)})return {format:'module',shortCircuit:true,source:'export const initializeWindowsSystemCommand=()=>"C:\\\\MediFlow OS\\\\System32\\\\taskkill.exe";'};
            if(url===${JSON.stringify(new URL('./windows-launcher-bootstrap/observe-command.mjs',import.meta.url).href)})return {format:'module',shortCircuit:true,source:'export {};'};
            if(url===${JSON.stringify(new URL('./windows-stop-integrity-smoke.mjs',import.meta.url).href)})return {format:'module',shortCircuit:true,source:'export const committedArchiveProbe=globalThis[Symbol.for("win-smoke-archive")];export const windowsTransactionTreeProbe=globalThis[Symbol.for("win-smoke-tree")];'};
            const result=next(url,context);if(url===${JSON.stringify(new URL('./ci-start-smoke.mjs',import.meta.url).href)})result.source=String(result.source).replaceAll('8000','60');return result;
        }});
        const late=[];process.on('unhandledRejection',error=>late.push(error.message));
        let error;try {await import(${JSON.stringify(new URL('./ci-start-smoke.mjs',import.meta.url).href)});}catch(value){error=value;}
        if(${JSON.stringify(outcome)}==='success'){
            assert.equal(error,undefined);assert.equal(starts,2);assert.equal(removed,1);
            assert.deepEqual(events,['start-1','commit','stop-1','integrity-1','start-2','integrity-2','stop-2','separate-tree-rollback']);
        }else{assert.match(error.message,/Arresto.*non verificato/u);assert.equal(starts,1);assert.equal(removed,0);assert.equal(live,true);assert.equal(fs.readdirSync(path.join(lock,'active')).length,1);}
        await new Promise(resolve=>setTimeout(resolve,70));assert.deepEqual(late,[]);
        console.log(JSON.stringify({outcome:${JSON.stringify(outcome)},simulatedWindows:true,events,starts,removed,ownerPreserved:live,late}));
    `],{encoding:'utf8',timeout:3000,env:{...process.env,PORT:'3000'}});
    assert.equal(result.status,0,result.stdout+result.stderr);t.diagnostic(result.stdout.trim());
});

test('synthetic archive smoke verifies committed content and rejects absent or changed data', async t => {
    const { openAdmittedSqlite } = await import('../lib/sqlite-maintenance-admission.mjs');
    const { committedArchiveProbe } = await import('./windows-stop-integrity-smoke.mjs');
    const directory=realpathSync(mkdtempSync(path.join(tmpdir(),'mf-archive-smoke-~')));
    t.after(()=>rmSync(directory,{recursive:true,force:true}));
    const token=crypto.randomUUID();
    assert.throws(()=>committedArchiveProbe(directory,token),{code:'ENOENT'});
    const initial=openAdmittedSqlite(path.join(directory,'medical.db'),{role:'synthetic-smoke-initializer'});initial.closeSync();
    committedArchiveProbe(directory,token,true);committedArchiveProbe(directory,token);
    assert.throws(()=>committedArchiveProbe(directory,crypto.randomUUID()),{code:'ERR_ASSERTION'});
});

test('synthetic incomplete transaction rolls back after original writer termination', async t => {
    const { openAdmittedSqlite } = await import('../lib/sqlite-maintenance-admission.mjs');
    const directory=realpathSync(mkdtempSync(path.join(tmpdir(),'mf-rollback-smoke-~'))),generation=crypto.randomUUID();
    const child=spawn(process.execPath,[fileURLToPath(new URL('./windows-stop-integrity-smoke.mjs',import.meta.url)),'--transaction-writer',directory,generation],{
        env:{...process.env,MEDIFLOW_DATA_DIR:directory,MEDIFLOW_E2E_DISABLE_LEGACY_COPY:'1'},detached:process.platform!=='win32',stdio:['ignore','ignore','pipe','ipc']});
    const events=[],terminal=Promise.all([once(child,'exit').then(value=>events.push({type:'exit',value})),once(child.stderr,'close').then(()=>events.push({type:'stderr-close'}))]);
    child.stderr.resume();
    t.after(async()=>{
        if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
        await waitForFixtureClose(terminal,5000);
        assert.throws(()=>process.kill(process.platform==='win32'?child.pid:-child.pid,0),{code:'ESRCH'});
        rmSync(directory,{recursive:true,force:true});
    });
    const [frame]=await waitForFixtureClose(once(child,'message'),8000);
    assert.equal(frame.generation,generation);assert.equal(frame.writer,child.pid);assert.equal(frame.openRows,128);assert.ok(frame.walBytes>0);
    assert.equal(await fetch('http://127.0.0.1:'+frame.port,{signal:AbortSignal.timeout(1000)}).then(response=>response.text()),generation);
    child.kill('SIGKILL');await waitForFixtureClose(terminal,5000);
    const lease=openAdmittedSqlite(path.join(directory,'synthetic.db'),{role:'synthetic-rollback-check',sqliteOptions:{fileMustExist:true}});
    try {assert.equal(lease.database.pragma('integrity_check',{simple:true}),'ok');assert.deepEqual(lease.database.prepare('SELECT id,value FROM synthetic_stop_rows').all(),[{id:'committed',value:generation}]);}
    finally {lease.closeSync();}
    t.diagnostic(JSON.stringify({actualOS:process.platform,windowsTreeQualified:false,originalPid:child.pid,generation,pgid:process.platform==='win32'?null:child.pid,frame,events}));
});

test('headless ordinary runtime cannot acknowledge plugin navigation', async t => {
    const f = await ordinaryLauncherFixture(t, 'agenti');
    await f.until(() => f.output().includes('Pronto:'));
    const receipt = JSON.parse(readFileSync(launcherReceiptFile(f.stateFiles.lockDirectory)));
    const endpoint = new URL('navigate', receipt.choiceUrl);
    const response = await fetch(endpoint, { method: 'POST', headers: { Origin: endpoint.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ intent: 'history', requestId: crypto.randomUUID(), expiresAt: Date.now() + 5000 }) });
    assert.notEqual(response.status, 202);
    assert.doesNotMatch(f.output(), /FIXTURE_NAVIGATION/);
    await assert.rejects(navigateOwnedLocalUiRuntime(f.child, 'history', new AbortController().signal, Date.now() + 5000, f.expected));
    assert.equal(JSON.parse(readFileSync(f.stateFiles.preferencesFile)).choice, 'agenti');
});

test('ordinary and plugin startup recover a stale owner before choosing pairing', async t => {
    for (const reuse of [false, true]) {
        for (const owner of [{ pid: 2147483647 }, { pid: process.pid, processIdentity: 'previous-process-generation' }]) {
            const f = await ordinaryLauncherFixture(t, 'web', ['--scelta', 'web'], reuse, true, {}, owner);
            await f.until(() => f.output().includes('Pronto:'));
            const receipt = JSON.parse(readFileSync(launcherReceiptFile(f.stateFiles.lockDirectory)));
            assert.equal(receipt.pid, f.child.pid);
            assert.equal(typeof receipt.processIdentity, 'string');
            const state = await (await fetch(new URL('state', receipt.choiceUrl))).json();
            assert.equal(state.navigationReady, true);
            if (reuse) assert.equal(await navigateOwnedLocalUiRuntime(f.child, 'history', AbortSignal.timeout(2000), Date.now() + 1500, f.expected), true);
            if (reuse) assert.equal(JSON.parse(readFileSync(f.stateFiles.preferencesFile)).choice, 'web');
        }
    }
});

test('cancelled navigation is bound to its request and cannot dispatch after a delayed handoff', async () => {
    const intents = [];
    let entered, release;
    const waiting = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const page = await createChoiceServer({ root: repoRoot,
        state: () => ({ ready: true, navigationReady: true }), choose() {}, install() {}, stop() {},
        async navigate(intent, request) { entered(); await gate; request.signal.throwIfAborted(); intents.push(intent); },
    });
    const endpoint = new URL('navigate', page.url), requestId = crypto.randomUUID();
    const post = (route, body, signal) => fetch(new URL(route, page.url), { method: 'POST', signal,
        headers: { Origin: endpoint.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const controller = new AbortController();
    try {
        const pending = post('navigate', { intent: 'history', requestId, expiresAt: Date.now() + 5000 }, controller.signal);
        // If the protocol is missing, the old launcher returns immediately instead of entering the handoff.
        await Promise.race([waiting, pending.then(r => assert.equal(r.status, 202))]);
        controller.abort();
        await assert.rejects(pending);
        assert.equal((await post('cancel-navigation', { requestId })).status, 202);
        release(); await new Promise(resolve => setTimeout(resolve, 20));
        assert.deepEqual(intents, []);
        assert.notEqual((await post('navigate', { intent: 'identity', requestId, expiresAt: Date.now() + 5000 })).status, 202);
    } finally { release(); await page.close(); }
});

test('internal reuse startup never overwrites ordinary preferences', async t => {
    const f = await ordinaryLauncherFixture(t, 'agenti', ['--scelta', 'web']);
    await f.until(() => f.output().includes('Pronto:'));
    assert.equal(JSON.parse(readFileSync(f.stateFiles.preferencesFile)).choice, 'agenti');
});

test('ordinary web runtime accepts navigation and keeps remembered preferences', async t => {
    const f = await ordinaryLauncherFixture(t, 'web');
    await f.until(() => f.output().includes('Pronto:'));
    assert.equal(await navigateOwnedLocalUiRuntime(f.child, 'history', new AbortController().signal, Date.now() + 5000, f.expected), true);
    await f.until(() => f.output().includes('FIXTURE_NAVIGATION'));
    assert.equal(JSON.parse(readFileSync(f.stateFiles.preferencesFile)).choice, 'web');
});


test('IPC cancellation revokes exactly its request before a delayed acknowledgement', async () => {
    const { EventEmitter } = await import('node:events');
    const child = new EventEmitter();
    Object.assign(child, { connected: true, exitCode: null, signalCode: null });
    const frames = [];
    child.send = (frame, done) => { frames.push(frame); done(); };
    const controller = new AbortController();
    const pending = navigateOwnedLocalUiRuntime(child, 'history', controller.signal);
    controller.abort(); await assert.rejects(pending);
    assert.equal(frames.length, 2);
    assert.equal(frames[1].type, 'mediflow-local-ui-cancel');
    assert.equal(frames[1].requestId, frames[0].requestId);
    child.emit('message', { type: 'mediflow-local-ui-result', requestId: frames[0].requestId, status: 'accepted' });
    assert.equal(child.listenerCount('message'), 0);
});

test('a rejected navigation handoff revokes its request before returning an error', async () => {
    const revoked = [], requestId = crypto.randomUUID();
    const page = await createChoiceServer({ root: repoRoot, state: () => ({ ready: true, navigationReady: true }),
        choose() {}, install() {}, stop() {}, navigate() { throw new Error('synthetic handoff failure'); },
        cancelNavigation(id) { revoked.push(id); },
    });
    try {
        const endpoint = new URL('navigate', page.url);
        const response = await fetch(endpoint, { method: 'POST', headers: { Origin: endpoint.origin, 'Content-Type': 'application/json' },
            body: JSON.stringify({ intent: 'history', requestId, expiresAt: Date.now() + 5000 }) });
        assert.notEqual(response.status, 202); assert.deepEqual(revoked, [requestId]);
    } finally { await page.close(); }
});


test('reuse-only startup retains ordinary optional service initialization', async t => {
    for (const reuse of [false, true]) {
        const f = await ordinaryLauncherFixture(t, 'web', [], reuse);
        await f.until(() => f.output().includes('Pronto:'));
        assert.equal(f.output().split('FIXTURE_OLLAMA_START').length - 1, 1, `reuse=${reuse}`);
    }
});

test('a public fingerprint and forged live PID cannot authorize a foreign listener', async () => {
    const sourceFingerprint = 'synthetic@0123456789ab:clean';
    const received = [];
    const server = createHttpServer((request, response) => {
        received.push(request.url);
        response.setHeader('Content-Type', 'application/json');
        if (request.url.endsWith('/state')) response.end(JSON.stringify({ ready: true, navigationReady: true, url: origin }));
        else if (request.url.endsWith('/navigate')) { response.statusCode = 202; response.end(); }
        else response.end(JSON.stringify({ revision: '0123456789ab', sourceFingerprint, fingerprint: 'public' }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
        for (const pid of [process.pid, 1]) await assert.rejects(navigateOwnedLocalUiRuntime({ pid, checkoutPath: repoRoot,
            dataDir: '/synthetic-only', choiceUrl: origin + '/' + 'a'.repeat(48) + '/' },
            'history', new AbortController().signal), /navigation_unavailable/);
        assert.deepEqual(received, []);
    } finally { await new Promise(resolve => server.close(resolve)); }
});

test('README reproduces the preference-preserving reuse-only invocation', () => {
    const readme = readFileSync(path.join(repoRoot, 'plugins/mediflow-local-ui/README.md'), 'utf8');
    assert.match(readme, /node scripts\/mediflow\.mjs --riusa/);
    assert.doesNotMatch(readme, /--scelta web --senza-browser --riusa/);
});


test('plugin refuses forged receipts, replacement ports and lock directory aliases at the real entry', async t => {
    const f = await ordinaryLauncherFixture(t, 'web');
    await f.until(() => f.output().includes('Pronto:'));
    const receiptFile = launcherReceiptFile(f.stateFiles.lockDirectory);
    const original = readFileSync(receiptFile);
    const requests = [];
    const foreign = createHttpServer((request, response) => { requests.push(request.url); response.end('{}'); });
    await new Promise(resolve => foreign.listen(0, '127.0.0.1', resolve));
    const script = `
        import assert from 'node:assert/strict';
        import cp from 'node:child_process';
        import { once } from 'node:events';
        import { registerHooks, syncBuiltinESMExports } from 'node:module';
        const spawn = cp.spawn, launchers = [];
        cp.spawn = (command, args, options) => {
            assert.equal(command, process.execPath);
            assert.deepEqual(args, [${JSON.stringify(path.join(f.source, 'scripts/mediflow.mjs'))}, '--riusa']);
            assert.equal(options.cwd, ${JSON.stringify(f.source)});
            const child = spawn(command, args, options);
            launchers.push({ child, exited: once(child, 'exit') });
            return child;
        };
        syncBuiltinESMExports();
        registerHooks({ load(url, context, next) {
            if (url === ${JSON.stringify(new URL('./launcher-helpers.mjs', import.meta.url).href)}) return { format: 'module', shortCircuit: true,
                source: 'export const readProductIdentity = () => ({ worktreeHash: "clean", revision: "aaaaaaaaaaaa" });' };
            return next(url, context);
        } });
        const { createLocalUiRuntimeNavigator } = await import(${JSON.stringify(new URL('./local-ui-runtime.mjs', import.meta.url).href)});
        const navigate = createLocalUiRuntimeNavigator({ sourceRoot: ${JSON.stringify(f.source)}, dataDir: ${JSON.stringify(f.data)}, revision: 'a'.repeat(40) });
        const keepAlive = setInterval(() => {}, 1000);
        try { await navigate('history', AbortSignal.timeout(3000)); process.exitCode = 7; }
        catch (error) { if (error.message !== 'navigation_unavailable') throw error; }
        finally {
            try {
                for (const {child} of launchers) if (child.connected) child.disconnect();
                await Promise.all(launchers.map(({exited}) => exited));
                assert.equal(launchers.length, 1);
            } finally { clearInterval(keepAlive); }
        }
    `;
    const deny = async () => {
        const processUnderTest = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'pipe'],
            env: { ...process.env, HOME: path.dirname(f.source) + '/home', USERPROFILE: path.dirname(f.source) + '/home',
                XDG_CONFIG_HOME: path.dirname(f.source) + '/home/config', APPDATA: path.dirname(f.source) + '/home/Roaming' } });
        const closed = Promise.all([once(processUnderTest, 'exit'), once(processUnderTest.stderr, 'close')]);
        let stderr = ''; processUnderTest.stderr.on('data', chunk => { stderr += chunk; });
        const timer = setTimeout(() => processUnderTest.kill('SIGKILL'), 5000);
        try { const [[status]] = await closed; assert.equal(status, 0, stderr); }
        finally { clearTimeout(timer); }
    };
    try {
        for (const pid of [process.pid, 1]) {
            atomicJson(receiptFile, { pid, checkoutPath: f.source + path.sep, dataDir: f.data,
                choiceUrl: `http://127.0.0.1:${foreign.address().port}/${'a'.repeat(48)}/` });
            await deny();
        }
        const reusedPort = foreign.address().port;
        await new Promise(resolve => foreign.close(resolve));
        await new Promise(resolve => foreign.listen(reusedPort, '127.0.0.1', resolve));
        await deny();
        const lock = f.stateFiles.lockDirectory, moved = lock + '.synthetic';
        renameSync(lock, moved); symlinkSync(moved, lock, 'dir');
        try { await deny(); } finally { rmSync(lock); renameSync(moved, lock); }
        rmSync(receiptFile); symlinkSync(f.stateFiles.preferencesFile, receiptFile);
        try { await deny(); } finally { rmSync(receiptFile); }
        assert.deepEqual(requests, []);
    } finally {
        try { writeFileSync(receiptFile, original, { mode: 0o600 }); }
        finally { await new Promise(resolve => { foreign.close(resolve); foreign.closeAllConnections(); }); }
    }
});

for (const scenario of ['remove-error', 'pending-launcher']) test(scenario === 'remove-error'
    ? 'a fixture cleanup error fails visibly without retaining the foreign listener'
    : 'denied fixture launchers exit before their working directory is removed', { timeout: 30000 }, async t => {
    const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-cleanup-regression-')));
    const trace = path.join(directory, 'fixture.json'), ledger = path.join(directory, 'launchers.ndjson'), loader = path.join(directory, 'fault.mjs');
    writeFileSync(loader, `
        import fs from 'node:fs';
        import path from 'node:path';
        import cp from 'node:child_process';
        import { syncBuiltinESMExports } from 'node:module';
        const remove = fs.rmSync, write = fs.writeFileSync, spawn = cp.spawn;
        const record = value => fs.appendFileSync(${JSON.stringify(ledger)}, JSON.stringify(value) + '\\n');
        cp.spawn = (command, args, options) => {
            const child = spawn(command, args, options);
            if (options?.detached && path.basename(options.cwd || '') === 'source') {
                record({pid:child.pid,directory:path.dirname(options.cwd),event:'spawn'});
                child.once('exit', () => record({pid:child.pid,event:'exit'}));
            }
            return child;
        };
        fs.writeFileSync = (file, bytes, ...args) => {
            if (${JSON.stringify(scenario)} === 'pending-launcher' && String(file).endsWith(path.join('source','scripts','mediflow.mjs'))) {
                bytes = String(bytes).replace('await bridgeExistingLocalUi(requestsDirectory,',
                    "const fixtureHold = setInterval(() => {},1000); process.once('disconnect', () => setTimeout(() => clearInterval(fixtureHold),500)); await bridgeExistingLocalUi(requestsDirectory,");
            }
            return write(file, bytes, ...args);
        };
        fs.rmSync = (file, ...args) => {
            if (path.basename(String(file)).startsWith('mediflow-ordinary-launcher-')) {
                fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify({ directory: String(file) }));
                if (${JSON.stringify(scenario)} === 'remove-error') throw Object.assign(new Error('SYNTHETIC_FIXTURE_CLEANUP_EPERM'), { code: 'EPERM' });
                const events = fs.existsSync(${JSON.stringify(ledger)}) ? fs.readFileSync(${JSON.stringify(ledger)},'utf8').trim().split('\\n').map(JSON.parse) : [];
                const launched = events.filter(event => event.event === 'spawn' && event.directory === String(file));
                if (!launched.length) throw new Error('FIXTURE_LAUNCH_OBSERVATION_MISSING');
                for (const {pid} of launched) {
                    try { process.kill(pid,0); }
                    catch (error) { if(error.code === 'ESRCH') continue; throw error; }
                    throw new Error('SYNTHETIC_FIXTURE_CWD_STILL_OWNED ' + pid);
                }
            }
            return remove(file, ...args);
        };
        syncBuiltinESMExports();`);
    const env = { ...process.env, NODE_OPTIONS: '--import=' + pathToFileURL(loader).href }; delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [...fixtureImportArguments(loader), '--test', '--test-isolation=none', '--test-reporter=spec',
        '--test-name-pattern=^plugin refuses forged receipts,', fileURLToPath(import.meta.url)],
        { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    t.after(async () => {
        await stopFixtureChild(child, closed);
        if (existsSync(ledger)) {
            const deadline = Date.now() + 5000;
            for (const {pid,event} of readFileSync(ledger,'utf8').trim().split('\n').map(JSON.parse)) if (event === 'spawn') for (;;) {
                try { process.kill(pid,0); } catch(error) { if(error.code === 'ESRCH') break; throw error; }
                assert.ok(Date.now() < deadline, 'Owned denied launcher did not exit');
                await new Promise(resolve => setTimeout(resolve,10));
            }
        }
        if (existsSync(trace)) rmSync(JSON.parse(readFileSync(trace)).directory, { recursive: true, force: true });
        rmSync(directory, { recursive: true, force: true });
    });
    const [code] = await waitForFixtureClose(closed, 20000);
    assert.equal(code, scenario === 'remove-error' ? 1 : 0, output);
    assert.match(output, scenario === 'remove-error' ? /SYNTHETIC_FIXTURE_CLEANUP_EPERM/u : /pass 1/u);
    assert.match(output, scenario === 'remove-error' ? /fail 1/u : /fail 0/u);
    assert.match(output, /cancelled 0/u);
});

test('disconnecting the plugin closes its owned runtime', { timeout: 12000 }, async t => {
    const f = await ordinaryLauncherFixture(t, 'web');
    await f.until(() => f.output().includes('Pronto:'));
    assert.equal(await navigateOwnedLocalUiRuntime(f.child, 'history', new AbortController().signal, Date.now() + 5000, f.expected), true);
    f.child.disconnect();
    await f.waitForTerminal();
    assert.equal(f.child.exitCode, 0);
    assert.equal(existsSync(path.join(f.stateFiles.lockDirectory, 'active')), false);
    await assert.rejects(navigateOwnedLocalUiRuntime(f.child, 'search', new AbortController().signal), /navigation_unavailable/);
});


for (const saturated of [false,true]) test(`IPC consumes waiting IDs before readiness${saturated ? ' at capacity' : ''}`, async t => {
    const f = await ordinaryLauncherFixture(t, 'web', [], true, 'startup-gated');
    await f.until(() => f.output().includes('FIXTURE_STARTUP_WAITING'));
    const send = frame => new Promise((resolve,reject) => {
        const timer=setTimeout(()=>{f.child.off('message',receive);reject(new Error('Fixture result missing'));},2000);
        const receive = result => { if (result.requestId === frame.requestId) { clearTimeout(timer);f.child.off('message',receive);resolve(result.status); } };
        f.child.on('message',receive);f.child.send(frame,error=>{if(error){clearTimeout(timer);f.child.off('message',receive);reject(error);}});
    });
    const request = () => ({type:'mediflow-local-ui-navigate',requestId:crypto.randomUUID(),intent:'history',expiresAt:Date.now()+7000,...f.expected});
    const first=request(),revoked=request();
    try {
        assert.equal(await send(first),'waiting');
        assert.equal(await send(revoked),'waiting');
        f.child.send({type:'mediflow-local-ui-cancel',requestId:revoked.requestId});
        if(saturated) for(let i=2;i<256;i++) assert.equal(await send(request()),'waiting');
        else for(const frame of [{...request(),patientId:'SYNTHETIC_SENTINEL'},{...request(),dataDir:'/synthetic/other'},
            {...request(),sourceFingerprint:'other-source'},{...request(),expiresAt:0},{...request(),expiresAt:Number.MAX_SAFE_INTEGER}]) assert.equal(await send(frame),'denied',JSON.stringify(frame));
    } finally { f.releaseStartup(); }
    await f.until(()=>f.output().includes('Pronto:'));
    assert.equal(await send(first),'denied');
    assert.equal(await send(revoked),'denied');
    assert.doesNotMatch(f.output(),/mediflow\.local-ui\.navigation\.v1/u);
    const next=request();assert.equal(await send(next),saturated?'denied':'accepted');
    assert.equal(await send(next),'denied');
    if(!saturated) {
        const reflected=[],receive=frame=>{if(frame.type==='mediflow-local-ui-result')reflected.push(frame);};
        f.child.on('message',receive);
        try {
            for(const requestId of ['not-a-uuid','-'.repeat(36),{}]) f.child.send({...request(),requestId});
            await new Promise(resolve=>setTimeout(resolve,20));
            assert.deepEqual(reflected,[],'Malformed IDs were reflected');
        } finally {f.child.off('message',receive);}
    }
    await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(f.output().split('\n').filter(line=>line.includes('mediflow.local-ui.navigation.v1')).length,saturated?0:1);
    t.diagnostic(JSON.stringify({saturated,waitingConsumed:true,cancelMonotonic:true,noQueue:true}));
});

test('IPC rejects replay, expiry, revoked IDs and extra fields without new navigation', async t => {
    const f = await ordinaryLauncherFixture(t, 'web');
    await f.until(() => f.output().includes('Pronto:'));
    const send = frame => new Promise(resolve => {
        const receive = result => { if (result.requestId === frame.requestId) { f.child.off('message', receive); resolve(result.status); } };
        f.child.on('message', receive); f.child.send(frame);
    });
    const request = { type: 'mediflow-local-ui-navigate', requestId: crypto.randomUUID(), intent: 'identity', expiresAt: Date.now() + 5000, ...f.expected };
    assert.equal(await send(request), 'accepted');
    assert.equal(await send(request), 'denied');
    for (const frame of [{ ...request, requestId: crypto.randomUUID(), expiresAt: 0 },
        { ...request, requestId: crypto.randomUUID(), patientId: 'SYNTHETIC_SENTINEL' }]) assert.equal(await send(frame), 'denied');
    const revoked = { ...request, requestId: crypto.randomUUID() };
    f.child.send({ type: 'mediflow-local-ui-cancel', requestId: revoked.requestId });
    assert.equal(await send(revoked), 'denied');
    await f.until(() => f.output().includes('FIXTURE_NAVIGATION'));
    const navigation = f.output().split('\n').filter(line => line.includes('mediflow.local-ui.navigation.v1'));
    assert.equal(navigation.length, 1);
});


test('the inherited peer must retain the expected archive and source generation', async t => {
    const f = await ordinaryLauncherFixture(t, 'web');
    await f.until(() => f.output().includes('Pronto:'));
    const results = [];
    const receive = frame => { if (frame?.type === 'mediflow-local-ui-result') results.push(frame); };
    f.child.on('message', receive);
    t.after(() => f.child.off('message', receive));
    for (const expected of [{ ...f.expected, dataDir: '/different-archive' },
        { ...f.expected, sourceFingerprint: 'different-generation' }]) {
        const first = results.length;
        await assert.rejects(navigateOwnedLocalUiRuntime(f.child, 'history', AbortSignal.timeout(2000), Date.now() + 5000, expected),
            { name: 'Error', message: 'navigation_unavailable' });
        const replies = results.slice(first);
        assert.equal(replies.length, 1);
        assert.equal(replies[0].status, 'denied');
        await f.until(() => f.output().includes('mediflow.local-ui.cancel.v1') && f.output().includes(replies[0].requestId));
        assert.doesNotMatch(f.output(), /mediflow\.local-ui\.navigation\.v1/u);
    }
    assert.equal(await navigateOwnedLocalUiRuntime(f.child, 'identity', AbortSignal.timeout(2000), Date.now() + 5000, f.expected), true);
    const accepted = results.at(-1);
    assert.equal(accepted.status, 'accepted');
    await f.until(() => f.output().includes('mediflow.local-ui.navigation.v1'));
    await f.cleanup();
    const navigations = f.output().split('\n').filter(line => line.startsWith('FIXTURE_NAVIGATION '))
        .map(line => JSON.parse(JSON.parse(line.slice('FIXTURE_NAVIGATION '.length))))
        .filter(frame => frame.schemaVersion === 'mediflow.local-ui.navigation.v1');
    assert.deepEqual(navigations.map(({ intent, requestId }) => ({ intent, requestId })),
        [{ intent: 'identity', requestId: accepted.requestId }]);
});


test('cold navigator waits for the inherited peer handshake before its first request', t => {
    const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-ipc-handshake-')));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const source = path.join(directory, 'source'), data = path.join(directory, 'data');
    mkdirSync(path.join(source, 'scripts'), { recursive: true }); mkdirSync(data);
    writeFileSync(path.join(source, 'scripts/mediflow.mjs'), `
        let connected = false;
        process.on('message', frame => {
            if (!connected) process.exit(1);
            if (frame.type === 'mediflow-local-ui-navigate') process.send({type:'mediflow-local-ui-result',requestId:frame.requestId,status:'accepted'});
        });
        process.once('disconnect', () => process.exit(0));
        setTimeout(() => {
            connected = true;
            process.send({type:'mediflow-local-ui-connected',dataDir:process.env.MEDIFLOW_DATA_DIR,sourceFingerprint:'synthetic'});
        }, 100);`);
    const script = `
        import { registerHooks } from 'node:module';
        registerHooks({ load(url, context, next) {
            if (url === ${JSON.stringify(new URL('./launcher-helpers.mjs', import.meta.url).href)}) return { format: 'module', shortCircuit: true,
                source: 'export const readProductIdentity = () => ({ worktreeHash: "clean", revision: "aaaaaaaaaaaa", sourceFingerprint:"synthetic" });' };
            return next(url, context);
        } });
        const { createLocalUiRuntimeNavigator } = await import(${JSON.stringify(new URL('./local-ui-runtime.mjs', import.meta.url).href)});
        const keepAlive = setInterval(() => {}, 1000);
        try { await createLocalUiRuntimeNavigator({sourceRoot:${JSON.stringify(source)}, dataDir:${JSON.stringify(data)}, revision:'a'.repeat(40)})('history',new AbortController().signal); }
        finally {clearInterval(keepAlive);}
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 15000, encoding:'utf8' });
    assert.equal(result.status, 0, result.stderr);
});


test('a public revision response cannot establish owned Web identity', async t => {
    const f = await ordinaryLauncherFixture(t, 'web', ['--scelta', 'web'], true, false);
    await f.until(() => f.output().includes('Pronto:') || f.output().includes('identità Web'));
    await assert.rejects(navigateOwnedLocalUiRuntime(f.child, 'history', AbortSignal.timeout(2000), Date.now() + 1500, f.expected));
    await f.waitForTerminal();
    assert.equal(f.child.exitCode, 1);
    assert.equal(existsSync(path.join(f.stateFiles.lockDirectory, 'active')), false);
    assert.doesNotMatch(f.output(), /FIXTURE_NAVIGATION/);
});

test('cancellation during an unverified Web startup sends no navigation frame', async t => {
    const f = await ordinaryLauncherFixture(t, 'web', ['--scelta', 'web'], true, 'invalid-delayed');
    await f.until(() => f.output().includes('FIXTURE_IDENTITY_PROOF'));
    f.child.send({ type: 'mediflow-local-ui-cancel', requestId: crypto.randomUUID() });
    await f.waitForTerminal();
    assert.equal(f.child.exitCode, 1);
    assert.doesNotMatch(f.output(), /FIXTURE_NAVIGATION/);
    const events = f.observations(), created = events.filter(event => event.type === 'child-created');
    assert.equal(created.length, 1);
    assert.deepEqual(events.filter(event => event.type === 'child-runtime').map(({node,execPath}) => ({node,execPath})),
        [{node:process.version,execPath:process.execPath}]);
    assert.equal(created[0].pgid, process.platform === 'win32' ? null : created[0].pid);
    const stopped = events.filter(event => event.type === 'stop-result');
    assert.ok(stopped.length > 0);
    for (const event of stopped) { assert.equal(event.cause, null); assert.equal(event.windowsTreeStopped, process.platform === 'win32'); }
    if (process.platform !== 'win32') {
        const calls = events.filter(event => event.type === 'owned-os-call');
        assert.deepEqual(calls.map(event => event.signal), [0, 'SIGTERM', 0]);
        assert.equal(calls[1].result, true);
        assert.equal(calls[2].error.code, 'ESRCH');
        assert.equal(calls[2].exitCode, 0);
        assert.ok(events.indexOf(calls[2]) > events.findIndex(event => event.type === 'child-exit'));
    }
    assert.equal(events.filter(event => event.type === 'child-exit' && event.generation === created[0].generation).length, 1);
    assert.equal(events.filter(event => event.type === 'child-stderr-close' && event.generation === created[0].generation).length, 1);
});

for (const [name, count, controlFault] of [
    ['cancellation during an unverified Web startup sends no navigation frame', 1],
    ['ordinary and plugin startup recover a stale owner before choosing pairing', 4],
    ['IPC cancellation during the Web identity proof cannot dispatch a late intent', 1],
    ['IPC rejects replay, expiry, revoked IDs and extra fields without new navigation', 1],
    ['ordinary and plugin startup recover a stale owner before choosing pairing', 4, 'reply-error'],
    ['IPC rejects replay, expiry, revoked IDs and extra fields without new navigation', 1, 'terminal-before-reply'],
    ['cancellation during an unverified Web startup sends no navigation frame', 1, 'windows-terminal'],
]) test(`unverified stop fails visibly and drains all owned fixtures: ${name}${controlFault ? " (" + controlFault + ")" : ""}`, { timeout: 30000 }, async t => {
    const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-stop-audit-~')));
    const audit = path.join(directory, 'cleanup.ndjson');
    const env = { ...process.env, MEDIFLOW_FIXTURE_STOP_DENY: '1', MEDIFLOW_FIXTURE_CONTROL_FAULT: controlFault || '', MEDIFLOW_FIXTURE_STOP_DENY_PLATFORM: controlFault === 'windows-terminal' ? 'win32' : '', MEDIFLOW_FIXTURE_OBSERVATION_AUDIT: audit };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ['--test', '--test-isolation=none', '--test-reporter=tap',
        '--test-name-pattern=^' + name + '$', fileURLToPath(import.meta.url)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    t.after(async () => { await stopFixtureChild(child, closed); rmSync(directory, { recursive: true, force: true }); });
    const [code] = await waitForFixtureClose(closed, 25000);
    assert.equal(code, 1, output);
    assert.match(output, /MEDIFLOW_FIXTURE_TERMINAL_UNCONFIRMED/u);
    assert.match(output, /fail 1/u); assert.match(output, /cancelled 0/u);
    assert.doesNotMatch(output, /asynchronous activity|uncaughtException|unhandledRejection/u);
    if (controlFault === 'reply-error') assert.match(output, /SYNTHETIC_FIXTURE_CONTROL_DELIVERY/u);
    if (name !== 'cancellation during an unverified Web startup sends no navigation frame') assert.match(output, /failureType: 'hookFailed'/u);
    const receipts = readFileSync(audit, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(receipts.length, count, output);
    for (const { observations: events, cleanupConfirmed, directory: fixture, launcher } of receipts) {
        assert.equal(cleanupConfirmed, true);
        assert.equal(existsSync(fixture), false);
        assert.equal(events.filter(event => event.type === 'hook-active' && event.node === process.version && event.execPath === process.execPath && event.url === pathToFileURL(path.join(fixture, 'source/scripts/mediflow.mjs')).href && event.url.includes('%7E')).length, 1);
        assert.ok(events.some(event => event.type === 'stop-result' && event.cause?.code === 'EPERM' && event.cause.message === 'SYNTHETIC_OBSERVED_STOP_EPERM'));
        const held = events.findIndex(event => event.type === 'owner-preserved' && event.ownerHeld && event.newClaimDenied);
        assert.ok(held >= 0 && held < events.findIndex(event => event.type === 'cleanup-start'));
        const created = events.filter(event => event.type === 'child-created');
        assert.equal(created.length, 1);
        assert.deepEqual(created.map(({actualOS,node,execPath,uv}) => ({actualOS,node,execPath,uv})),
            [{actualOS:process.platform,node:process.version,execPath:process.execPath,uv:process.versions.uv}]);
        for (const { pid, generation } of created) for (const type of ['child-exit', 'child-stderr-close']) {
            assert.equal(events.filter(event => event.type === type && event.pid === pid && event.generation === generation).length, 1);
        }
        assert.equal(events.filter(event => event.type === 'cleanup-group-absent').length, process.platform === 'win32' ? 0 : 1);
        assert.equal(events.filter(event => event.type === 'launcher-exit' && event.pid === launcher).length, 1);
        assert.equal(events.filter(event => event.type === 'launcher-stderr-close').length, 1);
        const requests = events.filter(event => event.type === 'control-request');
        assert.equal(requests.length, 1);
        assert.equal(events.filter(event => event.type === 'control-received' && event.requestId === requests[0].requestId && event.fixtureGeneration === requests[0].fixtureGeneration && event.pid === launcher).length, 1);
        if (controlFault === 'terminal-before-reply') {
            assert.equal(events.filter(event => event.type === 'control-closed-before-reply').length, 1);
            assert.equal(events.filter(event => event.type === 'control-acknowledged').length, 0);
        } else assert.equal(events.filter(event => event.type === 'control-replied' && event.requestId === requests[0].requestId).length, 1);
        if (controlFault === 'reply-error') assert.ok(events.some(event => event.type === 'control-failed' && event.code === 'SYNTHETIC_FIXTURE_CONTROL_DELIVERY'));
        if (controlFault === 'windows-terminal') assert.ok(events.some(event => event.type === 'fixture-owner-stop' && event.productStopConfirmed === false));

    }
    t.diagnostic(JSON.stringify({ expectedFailure: true, exit: code, failureType: output.match(/failureType: '([^']+)'/u)?.[1], receipts }));
});

test('cold navigator restarts after the owned launcher exits after handshake', t => {
    const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-ipc-handshake-')));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const source = path.join(directory, 'source'), data = path.join(directory, 'data');
    mkdirSync(path.join(source, 'scripts'), { recursive: true }); mkdirSync(data);
    writeFileSync(path.join(source, 'scripts/mediflow.mjs'), `
        process.on('message', () => {});
        process.once('disconnect', () => process.exit(0));
        setTimeout(() => {
            process.on('message', frame => {
                if (frame.type === 'mediflow-local-ui-navigate') { process.send({type:'mediflow-local-ui-result',requestId:frame.requestId,status:'accepted'}, () => { process.disconnect(); process.exit(0); }); }
            });
            process.send({type:'mediflow-local-ui-connected',dataDir:process.env.MEDIFLOW_DATA_DIR,sourceFingerprint:'synthetic'});
        }, 100);`);
    const script = `
        import { registerHooks } from 'node:module';
        registerHooks({ load(url, context, next) {
            if (url === ${JSON.stringify(new URL('./launcher-helpers.mjs', import.meta.url).href)}) return { format: 'module', shortCircuit: true,
                source: 'export const readProductIdentity = () => ({ worktreeHash: "clean", revision: "aaaaaaaaaaaa", sourceFingerprint:"synthetic" });' };
            return next(url, context);
        } });
        const { createLocalUiRuntimeNavigator } = await import(${JSON.stringify(new URL('./local-ui-runtime.mjs', import.meta.url).href)});
        const keepAlive = setInterval(() => {}, 1000);
        try { const navigate = createLocalUiRuntimeNavigator({sourceRoot:${JSON.stringify(source)}, dataDir:${JSON.stringify(data)}, revision:'a'.repeat(40)}); await navigate('history',new AbortController().signal); await new Promise(r=>setTimeout(r,150)); await navigate('identity',new AbortController().signal); }
        finally {clearInterval(keepAlive);}
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 20000, encoding:'utf8' });
    assert.equal(result.status, 0, result.stderr);
});

test('an existing ordinary launcher pairs only after code confirmation in its Web and revokes on lock', async t => {
    const f = await ordinaryLauncherFixture(t, 'web', [], false);
    await f.until(() => f.output().includes('Pronto:'));
    const receipt = JSON.parse(readFileSync(launcherReceiptFile(f.stateFiles.lockDirectory)));
    const state = await (await fetch(new URL('state', receipt.choiceUrl))).json();
    let output = '';
    const bridge = spawn(process.execPath, [path.join(f.source, 'scripts/mediflow.mjs'), '--riusa'], {
        env: f.environment, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    bridge.stderr.on('data', chunk => { output += chunk; });
    t.after(async () => { if (bridge.connected) { const exited = once(bridge, 'exit'); bridge.disconnect(); await exited; } });
    await f.until(() => output.includes('FIXTURE_OPEN '));
    const codeUrl = output.match(/FIXTURE_OPEN (http[^\s]+)/u)[1];
    const html = await (await fetch(codeUrl)).text();
    const code = html.match(/<code[^>]*>([a-f0-9]{24})<\/code>/u)[1];
    let pending;
    for (let index = 0; index < 100; index++) {
        pending = (await (await fetch(state.url + '/fixture-pairing')).json()).pending[0];
        if (pending) break;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(pending);
    await import('./register-strip-types-loader.mjs');
    const { fixture } = await import('../lib/security/local-ui-mcp-test-fixture.ts');
    const { waitForLocalUiNavigation } = await import('./local-ui-runtime.mjs');
    const mcp = fixture(false, (intent, signal) => waitForLocalUiNavigation(bridge, intent,
        AbortSignal.any([signal, AbortSignal.timeout(8000)]), Date.now() + 8000, f.expected));
    const mcpExited = once(mcp.child, 'exit');
    try {
        await mcp.request('tools/list', {});
        const first = await mcp.request('tools/call', {name:'mediflow.local_ui.navigate.v1',arguments:{intent:'search'}},11000);
        assert.deepEqual(first.result,{isError:true,content:[{type:'text',text:'MediFlow navigation unavailable. Complete startup or pairing in MediFlow, then retry. This request is no longer pending.'}]});
        assert.doesNotMatch(f.output(),/mediflow-local-ui-pair-use/u);
        assert.equal(await navigateOwnedLocalUiRuntime(bridge, 'history', AbortSignal.timeout(1500), Date.now()+1400, f.expected), false);
        let paired;
        const receive = frame => {
            if (frame?.type === 'mediflow-local-ui-paired') paired = frame;
        };
        bridge.on('message', receive);
        t.after(() => bridge.off('message', receive));
        const decision = await fetch(state.url + '/fixture-decision', { method: 'POST', body: JSON.stringify({nonce:pending.nonce, allow:true, code}) });
        assert.equal((await decision.json()).ok, true);
        await f.until(() => paired);
        assert.deepEqual(paired, { type: 'mediflow-local-ui-paired', ...f.expected });
        assert.doesNotMatch(f.output(),/mediflow-local-ui-pair-use/u);
        const second = await mcp.request('tools/call', {name:'mediflow.local_ui.navigate.v1',arguments:{intent:'search'}});
        assert.equal(second.result?.structuredContent?.status,'continue_in_mediflow', JSON.stringify(second));
        assert.equal(await navigateOwnedLocalUiRuntime(bridge, 'history', AbortSignal.timeout(1500), Date.now()+1400, f.expected), true);
        await fetch(state.url + '/fixture-lock');
        await f.until(() => !bridge.connected);
        await assert.rejects(navigateOwnedLocalUiRuntime(bridge, 'identity', AbortSignal.timeout(1000), Date.now()+900, f.expected));
        assert.equal((await (await fetch(state.url + '/fixture-pairing')).json()).active.length, 0);
        assert.equal(f.child.exitCode, null);
    } finally {
        mcp.runtime.terminate(); await mcpExited;
        if (bridge.connected) { const exited = once(bridge, 'exit'); bridge.disconnect(); await exited; }
    }
});

test('ordinary Web children preserve supported configuration through the plugin environment', async t => {
    const configured = { MEDIFLOW_ATHENA_MLX_GENERATE_BIN:'/synthetic/runner', MEDIFLOW_ATHENA_MODEL_DIR:'/synthetic/model',
      MEDIFLOW_ATHENA_MLX_PYTHON:'3.12', MEDIFLOW_ATHENA_MLX_LM_PACKAGE:'mlx-lm==0.29.1',
      MEDIFLOW_ATHENA_MAX_TOKENS:'512', MEDIFLOW_ATHENA_SEED:'17', MEDIFLOW_UVX_BIN:'/synthetic/uvx',
      MEDIFLOW_ICD_WHO_ENABLED:'1', MEDIFLOW_ICD_WHO_LOCAL_IMAGE_DIGEST:'synthetic-image',
      MEDIFLOW_ICD_WHO_LOCAL_DATASET_ID:'synthetic-dataset', MEDIFLOW_NETWORK_DISABLED:'1', MEDIFLOW_ATTACHMENT_MAX_BYTES:'4096' };
    const { ordinaryLauncherEnvironment } = await import('../plugins/mediflow-local-ui/src/runtime-environment.mjs');
    const environments = [];
    for (const [reuse, config] of [[false, configured], [true, ordinaryLauncherEnvironment('/synthetic', configured)]]) {
        const f = await ordinaryLauncherFixture(t, 'web', [], reuse, true, config);
        await f.until(() => f.output().includes('Pronto:'));
        const receipt = JSON.parse(readFileSync(launcherReceiptFile(f.stateFiles.lockDirectory)));
        const state = await (await fetch(new URL('state', receipt.choiceUrl))).json();
        const environment = await (await fetch(state.url + '/fixture-env')).json();
        environments.push(Object.fromEntries(Object.keys(configured).map(key=>[key,environment[key]])));
    }
    assert.deepEqual(environments[1], environments[0]);
    assert.deepEqual(environments[0], configured);
});


test('IPC cancellation during the Web identity proof cannot dispatch a late intent', async t => {
    const f = await ordinaryLauncherFixture(t, 'web', [], true, 'delayed');
    await f.until(() => f.output().includes('Pronto:'));
    const requestId = crypto.randomUUID();
    const result = new Promise(resolve => { const receive = frame => { if(frame.requestId === requestId) { f.child.off('message',receive); resolve(frame.status); } }; f.child.on('message',receive); });
    f.child.send({type:'mediflow-local-ui-navigate',requestId,intent:'history',expiresAt:Date.now()+5000,...f.expected});
    await f.until(() => (f.output().match(/FIXTURE_IDENTITY_PROOF/gu) ?? []).length >= 2);
    f.child.send({type:'mediflow-local-ui-cancel',requestId});
    assert.equal(await result, 'denied');
    assert.doesNotMatch(f.output(), /mediflow.local-ui.navigation.v1/);
});


test('Windows launcher frees checkout and archive locks after autonomous Web exit', {skip:process.platform!=='win32',timeout:120000},async t=>{
    const { WINDOWS_JOB_STARTUP_TIMEOUT_MS } = await import('./windows-runtime-job.mjs');
    const f=await ordinaryLauncherFixture(t,'web',[],true,true,{},null,{platform:'win32',job:true});
    await f.until(()=>f.output().includes('Pronto:'), WINDOWS_JOB_STARTUP_TIMEOUT_MS + 10000);
    const receipt=JSON.parse(readFileSync(f.runtimePid));
    assert.ok(receipt.pid>0);
    process.kill(receipt.pid,'SIGKILL');
    await f.waitForTerminal();
    assert.equal(f.child.exitCode,0,f.output());
    assert.equal(existsSync(path.join(f.stateFiles.lockDirectory,'active')),false);
    const archive=path.join(path.dirname(path.dirname(f.stateFiles.lockDirectory)),`local-ui-${crypto.createHash('sha256').update(f.data).digest('hex')}`,'launcher');
    assert.equal(existsSync(path.join(archive,'active')),false);
    const recovered=claimLauncher(f.stateFiles.lockDirectory,{checkoutPath:f.source});
    assert.equal(recovered.claimed,true);releaseLauncher(recovered);
    t.diagnostic(JSON.stringify({web:receipt.pid,launcher:f.child.pid,checkoutReleased:true,archiveReleased:true}));
});


test('chooser reports a retained client lease instead of announcing a completed stop',async t=>{
    const page=await createChoiceServer({root:repoRoot,state:()=>({ready:true}),choose(){},install(){},stop(){return false;}});
    t.after(()=>page.close());
    const endpoint=new URL('stop',page.url);
    const response=await fetch(endpoint,{method:'POST',headers:{Origin:endpoint.origin,'Content-Type':'application/json'},body:'{}'});
    assert.equal(response.status,409);assert.match(await response.text(),/altro client/u);
});


test('reusing a checkout with another archive never opens or leases its current Web',async t=>{
    const f=await ordinaryLauncherFixture(t,'web');await f.until(()=>f.output().includes('Pronto:'));
    const other=realpathSync(mkdtempSync(path.join(tmpdir(),'mf-other-archive-')));t.after(()=>rmSync(other,{recursive:true,force:true}));
    const result=spawnSync(process.execPath,[path.join(f.source,'scripts/mediflow.mjs'),'--riusa','--senza-browser'],
        {env:{...f.environment,MEDIFLOW_DATA_DIR:other},encoding:'utf8',timeout:5000});
    assert.equal(result.status,1,result.stdout+result.stderr);assert.match(result.stderr,/archivio diverso/u);
    const receipt=JSON.parse(readFileSync(launcherReceiptFile(f.stateFiles.lockDirectory)));
    const state=await (await fetch(new URL('state',receipt.choiceUrl))).json();
    assert.equal((await fetch(state.url)).status,200);
});

test('ordinary reuse across checkouts shares the archive owner before opening Web', async t => {
    const f = await ordinaryLauncherFixture(t, 'web', [], false);
    await f.until(() => f.output().includes('Pronto:'));
    const second = realpathSync(mkdtempSync(path.join(tmpdir(), 'mf-other-checkout-')));
    t.after(() => rmSync(second, { recursive: true, force: true }));
    const { cpSync } = await import('node:fs');
    cpSync(f.source, second, { recursive: true });
    appendFileSync(path.join(second, 'scripts/source-runtime.mjs'), "\nprocess.once('disconnect', () => process.exit(0));\n");
    t.diagnostic(JSON.stringify({directory:second,role:'secondary-checkout'}));
    const result = spawnSync(process.execPath, [path.join(second, 'scripts/mediflow.mjs'), '--scelta', 'web', '--senza-browser'],
        { env: f.environment, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /già attivo/u);
    const receipt = JSON.parse(readFileSync(launcherReceiptFile(f.stateFiles.lockDirectory)));
    const state = await (await fetch(new URL('state', receipt.choiceUrl))).json();
    assert.equal((await fetch(state.url)).status, 200);
});


test('crashed launcher cannot reclaim checkout or archive until the serving generation drains', {timeout:15000}, async t => {
 const f=launcherCrashFixture(t), old=f.start();const result=await old.next();assert.equal(result.claimed,true);
 const receiptFile=launcherReceiptFile(f.lock), ownerFile=path.join(path.dirname(receiptFile),'owner.json');
 const owner=JSON.parse(readFileSync(ownerFile));
 const {runtimeProcessIdentity}=await import('./runtime-leases.mjs');
 const web={pid:process.pid,start:runtimeProcessIdentity(process.pid),nonce:crypto.randomUUID()};
 atomicJson(ownerFile,{...owner,runtime:{kind:process.platform==='win32'?'windows-job':'posix-group',web,...(process.platform==='win32'?{guardian:web}:{pgid:process.pid})}});
 old.child.kill('SIGKILL');await old.closed;
 assert.throws(()=>claimLauncher(f.lock,{checkoutPath:repoRoot},{reuseLive:true}),/generazione.*arresto/u);
 const retired={...web,start:'previous-process-generation'};
 atomicJson(ownerFile,{...owner,runtime:{kind:process.platform==='win32'?'windows-job':'posix-group',web:retired,...(process.platform==='win32'?{guardian:retired}:{pgid:2147483647})}});
 const next=claimLauncher(f.lock,{checkoutPath:repoRoot});assert.equal(next.claimed,true);releaseLauncher(next);
});

test('Web admission publishes serving custody in both checkout and archive locks', {timeout:15000}, async t=>{
 const f=await ordinaryLauncherFixture(t,'web',['--scelta','web'],false,true);
 await f.until(()=>f.output().includes('Pronto:'));
 const archive=spawnSync(process.execPath,['--input-type=module','-e',`import {localUiArchiveLock} from ${JSON.stringify(new URL('./launcher-state.mjs',import.meta.url).href)}; console.log(localUiArchiveLock(${JSON.stringify(f.data)}));`],{env:f.environment,encoding:'utf8'});
 assert.equal(archive.status,0,archive.stderr);
 for(const directory of [f.stateFiles.lockDirectory,archive.stdout.trim()]) {
  const runtime=JSON.parse(readFileSync(path.join(path.dirname(launcherReceiptFile(directory)),'owner.json'))).runtime;
  assert.equal(runtime.kind,process.platform==='win32'?'windows-job':'posix-group');
  assert.equal(runtime.web.pid,f.observations().find(event=>event.type==='child-created').pid);
  assert.equal(typeof runtime.web.start,'string');assert.match(runtime.web.nonce,/^[a-f0-9-]{36}$/u);
 }
});


test('Windows Job closure during chooser switch keeps the launcher alive and starts the requested mode', {timeout:15000}, async t => {
    const f = await ordinaryLauncherFixture(t, 'web', ['--scelta','web'], false, true, {}, null,
        {platform:process.platform,job:'simulated'});
    await f.until(() => f.output().includes('Pronto:'));
    const receipt = JSON.parse(readFileSync(launcherReceiptFile(f.stateFiles.lockDirectory)));
    const endpoint = new URL('choose', receipt.choiceUrl);
    const response = await fetch(endpoint, {method:'POST',headers:{Origin:endpoint.origin,'Content-Type':'application/json'},
        body:JSON.stringify({choice:'agenti'}),signal:AbortSignal.timeout(1000)});
    assert.equal(response.status,202); await response.text();
    await f.until(() => (f.output().match(/Pronto:/gu) ?? []).length === 2 || f.child.exitCode !== null);
    assert.equal(f.child.exitCode,null,'The retired Windows Job closed the launcher during the switch');
    assert.equal(f.child.signalCode,null);
    const events = f.observations(), created = events.filter(event => event.type === 'child-created');
    assert.equal(created.length,2,f.output());
    assert.equal(created[1].argv.at(-1),'headless');
    assert.ok(events.findIndex(event => event.type === 'simulated-job-closed') < events.indexOf(created[1]));
    const state = await (await fetch(new URL('state',receipt.choiceUrl))).json();
    assert.equal(state.ready,true); assert.ok(state.url);
    assert.equal((await fetch(state.url)).status,200);
});


test('real MCP first search expires in the ordinary chooser and a new search succeeds', async t => {
    await import('./register-strip-types-loader.mjs');
    const { fixture } = await import('../lib/security/local-ui-mcp-test-fixture.ts');
    const { waitForLocalUiNavigation } = await import('./local-ui-runtime.mjs');
    for (const [session, navigationDeadlineMs] of [750, 750, 750, 750, 8000].entries()) await t.test(`chooser session ${session + 1}`, async t => {
        const f = await ordinaryLauncherFixture(t, 'web', ['--scegli'], true, true, { DISPLAY: ':synthetic' });
        await f.until(() => f.output().includes('Avvio:'));
        const receipt = { choiceUrl: f.output().match(/Avvio: (http[^\s]+)/u)[1] };
        const stateUrl = new URL('state', receipt.choiceUrl);
        assert.equal((await (await fetch(stateUrl)).json()).ready, false);
        const mcp = fixture(false, (intent, signal) => waitForLocalUiNavigation(f.child, intent,
            AbortSignal.any([signal, AbortSignal.timeout(navigationDeadlineMs)]), Date.now() + navigationDeadlineMs, f.expected));
        const exited = once(mcp.child, 'exit');
        try {
            await mcp.request('tools/list', {});
            const started = performance.now();
            const first = await mcp.request('tools/call', {name:'mediflow.local_ui.navigate.v1',arguments:{intent:'search'}},11000);
            assert.ok(performance.now() - started >= navigationDeadlineMs - 50);
            assert.deepEqual(first.result,{isError:true,content:[{type:'text',text:'MediFlow navigation unavailable. Complete startup or pairing in MediFlow, then retry. This request is no longer pending.'}]});
            assert.doesNotMatch(f.output(),/FIXTURE_NAVIGATION/u);
            const endpoint = new URL('choose',receipt.choiceUrl);
            const response = await fetch(endpoint,{method:'POST',headers:{Origin:endpoint.origin,'Content-Type':'application/json'},body:JSON.stringify({choice:'web'})});
            assert.equal(response.status,202); await response.text();
            await f.until(() => f.output().includes('Pronto:'));
            assert.doesNotMatch(f.output(),/FIXTURE_NAVIGATION/u);
            const second = await mcp.request('tools/call', {name:'mediflow.local_ui.navigate.v1',arguments:{intent:'search'}});
            assert.equal(second.result?.structuredContent?.status,'continue_in_mediflow', JSON.stringify(second));
            await f.until(() => f.output().includes('FIXTURE_NAVIGATION'));
            assert.equal((f.output().match(/FIXTURE_NAVIGATION/gu) ?? []).length,1);
        } finally { mcp.runtime.terminate(); await exited; }
    });
});


test('navigation deadlines tolerate Windows clock skew without extending the local budget or accepting expiry', async () => {
    const { localUiNavigationDeadline } = await import('./local-ui-navigation-deadline.mjs');
    const now = 100_000;
    for (const skew of [0, 3, 8, 16, 100]) {
        assert.equal(localUiNavigationDeadline(now + 8000 + skew, now), now + 8000);
    }
    assert.equal(localUiNavigationDeadline(now + 7990, now), now + 7990);
    for (const expiry of [now - 1, now, now + 8101, Number.MAX_SAFE_INTEGER, NaN, undefined]) {
        assert.equal(localUiNavigationDeadline(expiry, now), null);
    }
});


test('Windows Job startup follows bounded phases and rejects stalled or invalid helpers without retry', () => {
    const moduleUrl = new URL('./windows-runtime-job.mjs', import.meta.url).href;
    const sourceRuntimeUrl = new URL('./source-runtime.mjs', import.meta.url).href;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { EventEmitter } from 'node:events';
      import { registerHooks } from 'node:module';
      const timers = new Map(); let now = 0, next = 0, helper, spawns = 0;
      globalThis.setTimeout = (fn, delay) => { const id = ++next; timers.set(id, {fn, at:now + delay}); return id; };
      globalThis.clearTimeout = id => timers.delete(id);
      const advance = ms => { now += ms; for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); } };
      globalThis.fixture = {
        spawn(executable,args,options) { assert.equal(executable,process.execPath);assert.ok(args[0].endsWith('windows-runtime-job-helper.mjs'));assert.equal(args.length,2);assert.equal(options.env.NODE_OPTIONS,undefined);spawns++; return helper; },
        fs:{lstatSync(){ return {isFile:()=>true,isSymbolicLink:()=>false}; }},

        verifyChildOwner(){}, processOwner:()=>({pid:123}), runtimeProcessIdentity:()=> 'synthetic',
        verifySourceRuntime:()=>({web:'/synthetic',identity:{revision:'synthetic',branch:'synthetic',worktreeHash:'clean',sourceFingerprint:'synthetic'}}),
        createRequire:()=>()=>{globalThis.serverStarted=true;}
      };
      registerHooks({load(url,context,next){ const result=next(url,context); if(url === ${JSON.stringify(moduleUrl)}) {
        result.source=String(result.source)
          .replace("import fs from 'node:fs';", 'const {fs} = globalThis.fixture;')
          .replace("import { spawn } from 'node:child_process';", 'const {spawn} = globalThis.fixture;')

          .replace("import { processOwner, runtimeProcessIdentity, verifyChildOwner } from './runtime-leases.mjs';", 'const {processOwner,runtimeProcessIdentity,verifyChildOwner} = globalThis.fixture;');
      } else if(url === ${JSON.stringify(sourceRuntimeUrl)}) {
        result.source=String(result.source)
          .replace("import { createRequire } from 'node:module';", 'const {createRequire} = globalThis.fixture;')
          .replace('const { web, identity } = verifySourceRuntime(root);', 'const { web, identity } = globalThis.fixture.verifySourceRuntime(root);');
      } return result; }});
      const {containWindowsWeb,WINDOWS_JOB_PHASE_TIMEOUT_MS:budget}=await import(${JSON.stringify(moduleUrl)});
      const {startSourceRuntime}=await import(${JSON.stringify(sourceRuntimeUrl)});
      Object.defineProperty(process,'platform',{value:'win32'});
      Object.defineProperty(process,'connected',{value:true});
      process.chdir=()=>{};process.env.MEDIFLOW_WEB_OWNER_GATE='synthetic';
      const make = () => {
        helper=new EventEmitter(); helper.pid=123;helper.exitCode=null;helper.signalCode=null;helper.kill=()=>{helper.killed=true;};
        helper.stdin=new EventEmitter();helper.stdin.destroy=()=>{helper.destroyed=true;};helper.stdin.end=()=>{};
        helper.stdout=new EventEmitter();helper.stdout.setEncoding=()=>{};helper.stderr=new EventEmitter();
        return containWindowsWeb({}, {token:{nonce:'synthetic'},file:'synthetic'});
      };
      const frame = (type,extra={}) => helper.stdout.emit('data',JSON.stringify({type,nonce:'synthetic',...extra})+'\\n');
      process.env.NODE_OPTIONS='--import foreign';
      const runtime=startSourceRuntime('web');runtime.catch(()=>{});
      let pending=make();
      advance(budget-1);frame('bootstrap');advance(budget-1);frame('assigning');advance(budget-1);frame('ready');
      const job=await pending;assert.equal(spawns,1);
      assert.equal(globalThis.serverStarted,undefined);
      process.emit('message',{type:'mediflow-web-owner-start',nonce:'foreign'});
      assert.equal(globalThis.serverStarted,undefined);
      process.emit('message',{type:'mediflow-web-owner-start',nonce:'synthetic'});
      await runtime;assert.equal(globalThis.serverStarted,true);assert.equal(timers.size,0);
      frame('drained',{active:0});helper.emit('close',0);await job.closed;
      const missingOwner=assert.rejects(startSourceRuntime('web'),/Web owner timeout/);
      advance(3*budget);await missingOwner;assert.deepEqual(process.listeners('message').map(listener=>listener.name),['localVoiceEndpointFrame']);
      for (const phase of ['node','bootstrap','assigning']) {
        pending=make();const rejected=assert.rejects(pending,new RegExp('phase='+phase));
        if(phase!=='node') frame('bootstrap');if(phase==='assigning') frame('assigning');
        advance(budget);await rejected;assert.equal(helper.destroyed,true);assert.equal(helper.killed,true);assert.equal(timers.size,0);
        frame('ready');assert.equal(timers.size,0);
      }
      for (const scenario of ['duplicate','out-of-order','nonce','early-close']) {
        pending=make();const rejected=assert.rejects(pending,/Invalid Windows Job transition|nonce mismatch|cleanup unconfirmed/);
        if(scenario==='duplicate'){frame('bootstrap');frame('bootstrap');}
        if(scenario==='out-of-order')frame('ready');
        if(scenario==='nonce')frame('bootstrap',{nonce:'foreign'});
        if(scenario==='early-close')helper.emit('close',0);
        await rejected;assert.equal(timers.size,0);
      }
      assert.equal(spawns,8);
      console.log(JSON.stringify({simulatedHelper:true,slowProgressAccepted:true,stalledPhases:3,invalidTransitions:4,retries:0}));
    `], {encoding:'utf8',timeout:10000});
    assert.equal(result.status, 0, result.stdout + result.stderr);
});


test('Windows native binding verification releases the binary before returning to the launcher', {skip:process.platform!=='win32'}, async t => {
    const { cpSync } = await import('node:fs');
    const directory = mkdtempSync(path.join(tmpdir(), 'mf-binding-release-'));
    t.after(() => rmSync(directory, {recursive:true,force:true}));
    mkdirSync(path.join(directory,'node_modules'));
    writeFileSync(path.join(directory,'package.json'),'{}');
    for (const dependency of ['better-sqlite3','bindings','file-uri-to-path']) {
        cpSync(path.join(repoRoot,'node_modules',dependency),path.join(directory,'node_modules',dependency),{recursive:true});
    }
    const binary = path.join(directory,'node_modules/better-sqlite3/build/Release/better_sqlite3.node');
    const { chmodSync } = await import('node:fs');
    chmodSync(binary,0o600);
    const result = spawnSync(process.execPath,['--input-type=module','-e',`
      import fs from 'node:fs';
      import {verifyNativeBindingInChild} from ${JSON.stringify(new URL('./node-runtime-contract.mjs',import.meta.url).href)};
      verifyNativeBindingInChild(${JSON.stringify(directory)});
      if (process.report.getReport().sharedObjects.some(file => file.toLowerCase().endsWith(${JSON.stringify(binary.toLowerCase())}))) throw new Error('Native binding remains mapped in the launcher.');
      fs.unlinkSync(${JSON.stringify(binary)});
      console.log(JSON.stringify({binaryReleased:true,node:process.version}));
    `],{encoding:'utf8',timeout:30000});
    assert.equal(result.status,0,result.stdout+result.stderr);
    assert.match(result.stdout,/"binaryReleased":true/u);
});


test('chooser excludes the Web port atomically and never retries failed binds', () => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';import http from 'node:http';
      import {createChoiceServer} from ${JSON.stringify(new URL('./mediflow-launcher-page.mjs',import.meta.url).href)};
      const listen=http.Server.prototype.listen;
      const bind=(server,port)=>new Promise((resolve,reject)=>{server.once('error',reject);listen.call(server,port,'127.0.0.1',resolve);});
      const close=server=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
      for(const scenario of ['collision','first-failure','second-failure']) {
        const probe=http.createServer();await bind(probe,0);const webPort=probe.address().port;await close(probe);
        let calls=0,first,page,web;
        http.Server.prototype.listen=function(port,host,done){
          calls++;if(calls===1)first=this;
          if(scenario==='first-failure'||scenario==='second-failure'&&calls===2){
            process.nextTick(()=>this.emit('error',new Error('SYNTHETIC_BIND_FAILURE')));return this;
          }
          // Port zero may select the Web port again if its reservation was released.
          return listen.call(this,calls===1||!first.listening?webPort:port,host,done);
        };
        try {
          const pending=createChoiceServer({root:${JSON.stringify(repoRoot)},webPort,state:()=>({ready:false}),choose(){},install(){},stop(){}}).then(value=>(page=value));
          if(scenario==='collision') {
            await pending;assert.notEqual(page.server.address().port,webPort,'Chooser must not occupy its Web port');
            assert.equal(calls,2);assert.equal((await fetch(new URL('state',page.url))).status,200);
          } else {await assert.rejects(pending,/SYNTHETIC_BIND_FAILURE/);assert.equal(calls,scenario==='first-failure'?1:2);}
          web=http.createServer((_,response)=>response.end('synthetic'));await bind(web,webPort);
          assert.equal(await fetch('http://127.0.0.1:'+webPort).then(response=>response.text()),'synthetic');
        } finally {if(web)await close(web);if(page)await page.close();http.Server.prototype.listen=listen;}
      }
      console.log(JSON.stringify({forcedCollision:true,webPortReleased:true,bindErrorsPropagated:true,failureRetries:0}));
    `], {encoding:'utf8',timeout:10000});
    assert.equal(result.status,0,result.stdout+result.stderr);
});

test('ordinary Web startup waits for one cold identity proof within its startup deadline', async t => {
    const f = await ordinaryLauncherFixture(t, 'web', [], true, 'cold-identity');
    await f.until(() => f.output().includes('Pronto:'));
    assert.equal((f.output().match(/FIXTURE_IDENTITY_PROOF/gu) ?? []).length, 1, f.output());
});


test('synthetic crash writer retains its open transaction across garbage collection', async t => {
    const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'mf-writer-gc-')));
    const loader = path.join(directory, 'force-gc.mjs');
    writeFileSync(loader, `import http from 'node:http';
      const listen=http.Server.prototype.listen;
      http.Server.prototype.listen=function(...args) {
        const callback=args.at(-1);
        if(typeof callback==='function') args[args.length-1]=function(...values) {
          global.gc(); setImmediate(()=>{global.gc();setImmediate(()=>callback.apply(this,values));});
        };
        return listen.apply(this,args);
      };`);
    const generation = crypto.randomUUID();
    const child = spawn(process.execPath, ['--expose-gc', ...fixtureImportArguments(loader),
        path.join(repoRoot,'scripts/windows-stop-integrity-smoke.mjs'),'--transaction-writer',directory,generation], {
        env:{...process.env,MEDIFLOW_DATA_DIR:directory,MEDIFLOW_E2E_DISABLE_LEGACY_COPY:'1'},
        stdio:['ignore','ignore','pipe','ipc'],windowsHide:true,
    });
    let stderr = '';
    child.stderr.on('data', bytes => { stderr += bytes; });
    const closed = new Promise(resolve => child.once('close', resolve));
    t.after(async () => {
        if(child.pid && child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
        await closed;
        rmSync(directory,{recursive:true,force:true});
    });
    const ready = new Promise((resolve,reject) => {
        child.once('message',resolve);child.once('error',reject);
        closed.then(()=>reject(new Error('Synthetic writer closed before transaction readiness: '+stderr)));
    });
    const frame = await waitForFixtureClose(ready,10000);
    assert.equal(frame.type,'transaction-open');assert.equal(frame.generation,generation);
    assert.equal(frame.writer,child.pid);assert.equal(frame.openRows,128);assert.ok(frame.walBytes>0);
    assert.equal(await (await fetch('http://127.0.0.1:'+frame.port,{signal:AbortSignal.timeout(3000)})).text(),generation);
    child.kill('SIGKILL');await closed;
    const {openAdmittedSqlite} = await import('../lib/sqlite-maintenance-admission.mjs');
    const lease = openAdmittedSqlite(path.join(directory,'synthetic.db'),{role:'synthetic-gc-check',sqliteOptions:{fileMustExist:true}});
    try {
        assert.equal(lease.database.pragma('integrity_check',{simple:true}),'ok');
        assert.deepEqual(lease.database.prepare('SELECT id,value FROM synthetic_stop_rows ORDER BY id').all(),[{id:'committed',value:generation}]);
    } finally {lease.closeSync();}
});

for (const phase of ['guardian-pending','preparation-failed','preparation-failed-chooser']) test(`launcher preserves custody through ${phase}`, {timeout:15000}, async t => {
    const pending = phase === 'guardian-pending', chooser = phase === 'preparation-failed-chooser';
    const f = await ordinaryLauncherFixture(t,'web',[...chooser ? ['--scegli'] : [],'--scelta','web'],pending,true,chooser ? { DISPLAY: ':synthetic' } : {},null,
        {job: !pending && process.platform === 'win32' ? 'native' : 'simulated',guardianGate:pending,preparationFailure:!pending});
    if (pending) {
        await f.until(() => f.observations().some(event => event.type === 'simulated-job-created'));
        const file = launcherReceiptFile(f.stateFiles.lockDirectory), receipt = JSON.parse(readFileSync(file));
        const endpoint = new URL('stop',receipt.choiceUrl);
        const response = await fetch(endpoint,{method:'POST',headers:{Origin:endpoint.origin,'Content-Type':'application/json'},body:'{}'});
        assert.equal(response.status,200); await response.text();
        await f.until(() => f.output().includes('Arresto in corso.'));
        try {
            assert.ok(existsSync(file));
            assert.doesNotMatch(f.output(),/MediFlow arrestato\./u);
        } finally { f.releaseStartup(); }
    }
    if (!pending) {
        await f.until(() => f.output().includes('FIXTURE_PREPARATION_WAITING'));
        try {
            const file = launcherReceiptFile(f.stateFiles.lockDirectory);
            const owner = JSON.parse(readFileSync(path.join(path.dirname(file),'owner.json')));
            assert.equal(owner.runtime.kind,'windows-job');
            assert.ok(owner.runtime.web.pid > 0);
            assert.ok(owner.runtime.guardian.pid > 0);
        } finally { f.releaseStartup(); }
    }
    if (chooser) {
        await f.until(() => f.output().includes('npm run build non completato'));
        const receipt = JSON.parse(readFileSync(launcherReceiptFile(f.stateFiles.lockDirectory)));
        const state = await (await fetch(new URL('state',receipt.choiceUrl))).json();
        assert.equal(state.step,'errore'); assert.equal(state.ready,false);
        const endpoint = new URL('stop',receipt.choiceUrl);
        const response = await fetch(endpoint,{method:'POST',headers:{Origin:endpoint.origin,'Content-Type':'application/json'},body:'{}'});
        assert.equal(response.status,200); await response.text();
    }
    await f.waitForTerminal();
    assert.equal(existsSync(path.join(f.stateFiles.lockDirectory,'active')),false,f.output());
    assert.match(f.output(),/MediFlow arrestato\./u);
    assert.doesNotMatch(f.output(),/Arresto non verificato|cleanup unconfirmed/u);
    assert.ok(f.observations().some(event => event.type === (pending ? 'simulated-job-closed' : 'preparation-closed')));
    assert.equal(f.child.exitCode,pending || chooser ? 0 : 1);
});


test('ordinary launcher refuses stop while version preparation owns live descendants', {timeout:15000}, async t => {
    const f = await ordinaryLauncherFixture(t, 'web', ['--scelta','web'], false, true, {}, null,
        {job:'native',preparationGate:true});
    await f.until(() => /^FIXTURE_PREPARATION_WAITING$/mu.test(f.output()));
    const file = launcherReceiptFile(f.stateFiles.lockDirectory), receipt = JSON.parse(readFileSync(file));
    const endpoint = new URL('stop',receipt.choiceUrl);
    const stop = () => fetch(endpoint,{method:'POST',headers:{Origin:endpoint.origin,'Content-Type':'application/json'},body:'{}'});
    try {
        const state = await (await fetch(new URL('state',receipt.choiceUrl))).json();
        assert.equal(state.step,'versione'); assert.equal(state.busy,true); assert.equal(state.ready,false);
        const response = await stop();
        const message = await response.text();
        if (response.status === 200) {
            try { await f.waitForTerminal(); } catch (error) { t.diagnostic(error.message); }
        }
        assert.equal(response.status,409,message);
        assert.match(message,/preparazione/iu);
        assert.equal(existsSync(file),true);
        assert.equal(f.child.exitCode,null);
        const preparation = f.observations().find(event => event.type === 'child-created');
        assert.equal(process.kill(preparation.pid,0),true);
        assert.equal(f.observations().some(event => event.type === 'owned-os-call' && event.signal !== 0),false);
        assert.doesNotMatch(f.output(),/Arresto in corso|Pronto:/u);
    } finally { f.releaseStartup(); }
    await f.until(() => f.output().includes('Pronto:'));
    const response = await stop();
    assert.equal(response.status,200); await response.text();
    await f.waitForTerminal();
    assert.equal(f.child.exitCode,0);
    assert.equal(existsSync(file),false);
    assert.equal(existsSync(path.join(f.stateFiles.lockDirectory,'active')),false);
    const archiveLock = localUiArchiveLock(f.data,{home:f.environment.HOME,env:f.environment});
    assert.equal(existsSync(path.join(archiveLock,'active')),false);
    assert.match(f.output(),/MediFlow arrestato\./u);
    assert.doesNotMatch(f.output(),/Arresto non verificato/u);
});

function fakeVoiceBinary(t) {
    const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-fake-voice-')));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const binary = path.join(directory, 'mediflow-voice');
    writeFileSync(binary, `#!${process.execPath}
const crypto = require('node:crypto'), http = require('node:http');
let key = null, pending = '';
const mac = message => crypto.createHmac('sha256', key).update(message).digest('hex');
const server = http.createServer((request, response) => {
  const [time, nonce, signature] = String(request.headers['x-mediflow-voice-auth']).split('.');
  const valid = signature === mac('mediflow.local-voice.v1:request:' + request.method + ' ' + request.url + ':' + time + ':' + nonce);
  const status = valid && request.url === '/v1/status' ? 200 : 401;
  response.writeHead(status, { 'content-type': 'application/json', 'x-mediflow-voice-proof': mac('mediflow.local-voice.v1:response:' + nonce + ':' + status) });
  response.end(JSON.stringify(status === 200 ? { service: 'mediflow-voice', model: 'ready', session: null } : { error: 'auth' }));
});
process.stdin.on('data', chunk => {
  if (key) return;
  pending += chunk;
  if (!pending.includes('\\n')) return;
  key = Buffer.from(pending.slice(0, pending.indexOf('\\n')), 'hex');
  server.listen(0, '127.0.0.1', () => process.stdout.write('MEDIFLOW_LOCAL_VOICE_READY ' + JSON.stringify({ port: server.address().port }) + '\\n'));
});
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
`, { mode: 0o755 });
    return binary;
}

function voiceManifestForBytes(bytes) {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    return {
        schemaVersion: 1,
        version: '0.9.1',
        binary: 'mediflow-voice',
        relativePath: 'native/local-voice/bin/darwin-arm64/mediflow-voice',
        platforms: {
            [`${process.platform}-${process.arch}`]: {
                sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
                bytes: buffer.length,
            },
        },
    };
}

function voiceManifestForFile(file) {
    return voiceManifestForBytes(readFileSync(file));
}

function liveVoicePids(f) {
    const exited = new Set(f.observations().filter(event => event.type === 'voice-exit').map(event => event.pid));
    return f.observations().filter(event => event.type === 'voice-created' && !exited.has(event.pid)).map(event => event.pid);
}

async function launcherVoice(f) {
    const receipt = JSON.parse(readFileSync(launcherReceiptFile(f.stateFiles.lockDirectory)));
    const state = await (await fetch(new URL('state', receipt.choiceUrl))).json();
    const web = await (await fetch(state.url + '/fixture-voice')).json();
    return { state, web };
}

async function voiceSettles(f, predicate, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const observed = await launcherVoice(f);
        if (predicate(observed)) return observed;
        assert.ok(Date.now() < deadline, JSON.stringify(observed) + f.output());
        await new Promise(resolve => setTimeout(resolve, 50));
    }
}

const PROCESS_TABLE_MAX_BUFFER = 256 * 1024 * 1024;
const voiceSkip = process.platform === 'darwin' ? false : 'il servizio della voce parte solo su macOS';

test('launcher starts the voice service, the Web receives its address and secret, and a fallen service is never reused', { skip: voiceSkip, timeout: 60_000 }, async t => {
    const binary = fakeVoiceBinary(t);
    const f = await ordinaryLauncherFixture(t, 'web', [], true, true, { MEDIFLOW_LOCAL_VOICE_BINARY: binary }, null, null, { manifest: voiceManifestForFile(binary) });
    await f.until(() => f.output().includes('Pronto:'));
    const first = await voiceSettles(f, ({ state }) => state.voice === 'ready');
    assert.match(first.web.url, /^http:\/\/127\.0\.0\.1:\d+$/u);
    assert.equal(first.web.available, true, JSON.stringify(first));
    assert.deepEqual(first.state.services, [{ id: 'voice', title: 'Registrazione della visita', detail: 'Pronta.', ready: true }]);
    const environment = await (await fetch(first.state.url + '/fixture-env')).json();
    assert.equal(environment.MEDIFLOW_LOCAL_VOICE_URL, first.web.url);
    assert.match(environment.MEDIFLOW_LOCAL_VOICE_SECRET, /^[a-f0-9]{64}$/u);
    const secret = environment.MEDIFLOW_LOCAL_VOICE_SECRET;
    assert.ok(!f.output().includes(secret), 'secret in the launcher log');
    assert.ok(!execFileSync('/bin/ps', ['-A', '-o', 'args='], { encoding: 'utf8', maxBuffer: PROCESS_TABLE_MAX_BUFFER }).includes(secret), 'secret in a process argument');

    const seen = new Set([first.web.url]);
    for (let fall = 1; fall <= 3; fall++) {
        const [pid] = liveVoicePids(f);
        assert.ok(pid, 'voice service not running');
        process.kill(pid, 'SIGKILL');
        const after = await voiceSettles(f, ({ web, state }) => web.url !== null && !seen.has(web.url) && web.available && state.voice === 'ready');
        seen.add(after.web.url);
    }
    const [lastPid] = liveVoicePids(f);
    process.kill(lastPid, 'SIGKILL');
    const gone = await voiceSettles(f, ({ web, state }) => web.url === null && state.voice === 'stopped');
    assert.equal(gone.web.available, false);
    assert.equal(gone.state.services[0].detail, 'Non attiva. Riapri MediFlow per riprovare.');
    assert.deepEqual(liveVoicePids(f), []);
    assert.match(f.output(), /registrazione locale non disponibile/u);
    assert.ok(!f.output().includes(secret));
});

test('another process of the same user finds the voice secret neither in the environment nor in the arguments of the service and of the Web runtime', { skip: voiceSkip, timeout: 60_000 }, async t => {
    const binary = fakeVoiceBinary(t);
    const f = await ordinaryLauncherFixture(t, 'web', [], true, true, { MEDIFLOW_LOCAL_VOICE_BINARY: binary }, null, null, { manifest: voiceManifestForFile(binary) });
    await f.until(() => f.output().includes('Pronto:'));
    const { state } = await voiceSettles(f, ({ web, state }) => web.available && state.voice === 'ready');
    const environment = await (await fetch(state.url + '/fixture-env')).json();
    const secret = environment.MEDIFLOW_LOCAL_VOICE_SECRET;
    assert.match(secret, /^[a-f0-9]{64}$/u, 'the Web runtime did not receive the secret through the launcher channel');
    const [voicePid] = liveVoicePids(f);
    const webPids = f.observations().filter(event => event.type === 'child-runtime').map(event => event.pid);
    const table = execFileSync('/bin/ps', ['-E', '-ww', '-A', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: PROCESS_TABLE_MAX_BUFFER }).split('\n');
    const row = pid => table.find(line => line.trim().startsWith(`${pid} `));
    assert.ok(row(voicePid), 'voice service missing from the process table');
    assert.ok(webPids.some(pid => row(pid)), 'Web runtime missing from the process table');
    assert.equal(row(voicePid).includes(secret), false, 'secret readable with ps -E in the voice service');
    for (const pid of webPids) assert.equal(row(pid)?.includes(secret) ?? false, false, 'secret readable with ps -E in the Web runtime');
    assert.equal(table.some(line => line.includes(secret)), false, 'secret readable with ps -E in some process');
});

test('launcher children keep the Web identity key and shell API token out of process metadata', { skip: voiceSkip, timeout: 60_000 }, async t => {
    const binary = fakeVoiceBinary(t);
    const tlsPort = await reservedNonEphemeralPort();
    const token = crypto.randomUUID();
    const f = await ordinaryLauncherFixture(t, 'web', [], true, true, {
        MEDIFLOW_LOCAL_VOICE_BINARY: binary, MEDIFLOW_TLS_PORT: String(tlsPort), MEDIFLOW_LOCAL_API_TOKEN: token,
        MEDIFLOW_TLS_BIND_HOST: '0.0.0.0', MEDIFLOW_TLS_LOOPBACK_PROBE: '0',
        MEDIFLOW_TLS_NETWORK_MODE: 'local-only', MEDIFLOW_HTTP_TARGET: 'http://127.0.0.1:9',
        MEDIFLOW_TLS_PAIRING_RATE_LIMIT: '100000', MEDIFLOW_TLS_PAIRING_WINDOW_MS: '1',
    }, null, null, { manifest: voiceManifestForFile(binary) });
    writeFileSync(path.join(f.data, 'local-api-token'), token, { mode: 0o600 });
    writeFileSync(path.join(f.data, 'fixture-network-mode'), 'network-home-base');
    await f.until(() => f.output().includes('Pronto:'));
    await voiceSettles(f, ({ state, web }) => web.available && state.lan.state === 'on');

    const processes = execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
        .trim().split('\n').map(line => line.trim().split(/\s+/u).map(Number));
    const descendants = new Set([f.child.pid]);
    for (let previous = 0; descendants.size !== previous;) {
        previous = descendants.size;
        for (const [pid, parent] of processes) if (descendants.has(parent)) descendants.add(pid);
    }
    descendants.delete(f.child.pid);
    for (const type of ['child-runtime', 'voice-created', 'lan-proxy-created']) {
        const found = f.observations().find(event => event.type === type);
        assert.ok(descendants.has(found?.pid), type + ' was not inspected');
    }
    const metadata = execFileSync('/bin/ps', ['-E', '-ww', '-p', [...descendants].join(','), '-o', 'pid=,command='], { encoding: 'utf8' });
    const fingerprint = f.observations().find(event => event.type === 'web-identity-fingerprint');
    assert.match(fingerprint?.digest ?? '', /^[a-f0-9]{64}$/u);
    const keyPresent = (metadata.match(/[a-f0-9]{64}/gu) ?? [])
        .some(candidate => crypto.hash('sha256', candidate) === fingerprint.digest);
    const exposed = [
        ['Web identity key', /(?:^|\s)MEDIFLOW_LOCAL_UI_WEB_SECRET=/u.test(metadata) || keyPresent],
        ['shell API token', /(?:^|\s)MEDIFLOW_LOCAL_API_TOKEN=/u.test(metadata) || metadata.includes(token)],
    ].filter(([, present]) => present).map(([name]) => name);
    assert.deepEqual(exposed, []);

    const proxy = f.observations().find(event => event.type === 'lan-proxy-created');
    const proxyMetadata = metadata.split('\n').find(line => line.trim().startsWith(`${proxy.pid} `));
    const status = JSON.parse(readFileSync(path.join(f.data, 'runtime-status.json'), 'utf8'));
    assert.ok(proxyMetadata);
    assert.ok(!['0.0.0.0', '::', '[::]'].includes(status.bindHost));
    assert.ok(proxyMetadata.includes(` MEDIFLOW_TLS_BIND_HOST=${status.bindHost} `));
    assert.ok(proxyMetadata.includes(' MEDIFLOW_TLS_LOOPBACK_PROBE=1 '));
    assert.ok(proxyMetadata.includes(' MEDIFLOW_TLS_NETWORK_MODE=network-home-base '));
    assert.ok(proxyMetadata.includes(` MEDIFLOW_HTTP_TARGET=${status.httpTarget}`));
    assert.doesNotMatch(proxyMetadata, /\bMEDIFLOW_TLS_PAIRING_(?:RATE_LIMIT|WINDOW_MS)=/u);
});

test('launcher stops the voice service with MediFlow', { skip: voiceSkip, timeout: 60_000 }, async t => {
    const binary = fakeVoiceBinary(t);
    const f = await ordinaryLauncherFixture(t, 'web', [], true, true, { MEDIFLOW_LOCAL_VOICE_BINARY: binary }, null, null, { manifest: voiceManifestForFile(binary) });
    await f.until(() => f.output().includes('Pronto:'));
    await voiceSettles(f, ({ web }) => web.available);
    assert.equal(liveVoicePids(f).length, 1);
    await f.cleanup();
    assert.match(f.output(), /MediFlow arrestato/u);
    assert.deepEqual(liveVoicePids(f), []);
});

test('launcher starts a verified voice binary at the default repository path', { skip: voiceSkip, timeout: 60_000 }, async t => {
    const binary = fakeVoiceBinary(t);
    const bytes = readFileSync(binary);
    const f = await ordinaryLauncherFixture(t, 'web', [], true, true, { MEDIFLOW_LOCAL_VOICE_BINARY: '' }, null, null, {
        installBytes: bytes,
        manifest: voiceManifestForBytes(bytes),
    });
    await f.until(() => f.output().includes('Pronto:'));
    const ready = await voiceSettles(f, ({ state }) => state.voice === 'ready');
    assert.equal(ready.web.available, true);
    assert.deepEqual(ready.state.services, [{ id: 'voice', title: 'Registrazione della visita', detail: 'Pronta.', ready: true }]);
    await f.cleanup();
    assert.deepEqual(liveVoicePids(f), []);
});

test('launcher refuses a voice binary altered by one byte and explains why in the Status row', { skip: voiceSkip, timeout: 60_000 }, async t => {
    const binary = fakeVoiceBinary(t);
    const original = readFileSync(binary);
    const altered = Buffer.from(original);
    altered[altered.length - 1] ^= 0x01;
    const f = await ordinaryLauncherFixture(t, 'web', [], true, true, { MEDIFLOW_LOCAL_VOICE_BINARY: '' }, null, null, {
        installBytes: altered,
        manifest: voiceManifestForBytes(original),
    });
    await f.until(() => f.output().includes('Pronto:'));
    const { state, web } = await launcherVoice(f);
    assert.deepEqual(web, { url: null, available: false, status: null });
    assert.equal(state.voice, 'untrusted');
    assert.deepEqual(state.services, [{
        id: 'voice',
        title: 'Registrazione della visita',
        detail: 'La registrazione della visita non è disponibile: reinstalla MediFlow.',
        ready: false,
    }]);
    assert.deepEqual(liveVoicePids(f), []);
    assert.equal(f.observations().filter(event => event.type === 'voice-created').length, 0);
});

test('launcher refuses MEDIFLOW_LOCAL_VOICE_BINARY without a matching pinned SHA-256', { skip: voiceSkip, timeout: 60_000 }, async t => {
    const binary = fakeVoiceBinary(t);
    const f = await ordinaryLauncherFixture(t, 'web', [], true, true, { MEDIFLOW_LOCAL_VOICE_BINARY: binary });
    await f.until(() => f.output().includes('Pronto:'));
    const { state, web } = await launcherVoice(f);
    assert.deepEqual(web, { url: null, available: false, status: null });
    assert.equal(state.voice, 'untrusted');
    assert.deepEqual(state.services, [{
        id: 'voice',
        title: 'Registrazione della visita',
        detail: 'La registrazione della visita non è disponibile: reinstalla MediFlow.',
        ready: false,
    }]);
    assert.deepEqual(liveVoicePids(f), []);
    assert.equal(f.observations().filter(event => event.type === 'voice-created').length, 0);
});

test('without the voice binary the Web gets no voice address, even one inherited from the shell', { timeout: 60_000 }, async t => {
    const f = await ordinaryLauncherFixture(t, 'web', [], true, true, { MEDIFLOW_LOCAL_VOICE_BINARY: path.join(tmpdir(), `mediflow-voice-absent-${crypto.randomUUID()}`),
        MEDIFLOW_LOCAL_VOICE_URL: 'http://127.0.0.1:4100', MEDIFLOW_LOCAL_VOICE_SECRET: 'a'.repeat(64) });
    await f.until(() => f.output().includes('Pronto:'));
    const { state, web } = await launcherVoice(f);
    assert.deepEqual(web, { url: null, available: false, status: null });
    assert.equal(state.voice, process.platform === 'darwin' ? 'absent' : 'unsupported');
    assert.deepEqual(state.services.map(row => row.detail), process.platform === 'darwin' ? ['La registrazione della visita non è disponibile: reinstalla MediFlow.'] : []);
});

test('launcher with the real voice binary and the installed model', { skip: voiceSkip || (process.env.MEDIFLOW_LOCAL_VOICE_REAL_BINARY ? false : 'MEDIFLOW_LOCAL_VOICE_REAL_BINARY non impostato'), timeout: 120_000 }, async t => {
    const binary = process.env.MEDIFLOW_LOCAL_VOICE_REAL_BINARY;
    const models = localVoiceModelsDirectory();
    const f = await ordinaryLauncherFixture(t, 'web', [], true, true, { MEDIFLOW_LOCAL_VOICE_BINARY: binary, MEDIFLOW_LOCAL_VOICE_MODELS: models }, null, null, { manifest: voiceManifestForFile(binary) });
    await f.until(() => f.output().includes('Pronto:'), 60_000);
    const ready = await voiceSettles(f, ({ state }) => state.voice !== 'absent', 60_000);
    assert.equal(ready.state.voice, 'ready', JSON.stringify(ready));
    assert.equal(ready.web.status.model, 'ready');
    assert.equal(ready.web.available, true);
    const [pid] = liveVoicePids(f);
    process.kill(pid, 'SIGKILL');
    const after = await voiceSettles(f, ({ web }) => web.url !== ready.web.url && web.available, 60_000);
    assert.equal(after.web.status.model, 'ready');
    await f.cleanup();
    assert.deepEqual(liveVoicePids(f), []);
});

test('a voice service that falls or restarts while the Web starts never leaves the Web on the dead address', () => {
    const sourceRuntimeUrl = new URL('./source-runtime.mjs', import.meta.url).href;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { registerHooks } from 'node:module';
      globalThis.fixture = {
        verifySourceRuntime:()=>({web:'/synthetic',identity:{revision:'synthetic',branch:'synthetic',worktreeHash:'clean',sourceFingerprint:'synthetic'}}),
        createRequire:()=>()=>{globalThis.serverStarted=true;}
      };
      registerHooks({load(url,context,next){ const result=next(url,context); if(url === ${JSON.stringify(sourceRuntimeUrl)}) {
        result.source=String(result.source)
          .replace("import { createRequire } from 'node:module';", 'const {createRequire} = globalThis.fixture;')
          .replace('const { web, identity } = verifySourceRuntime(root);', 'const { web, identity } = globalThis.fixture.verifySourceRuntime(root);');
      } return result; }});
      const {startSourceRuntime}=await import(${JSON.stringify(sourceRuntimeUrl)});
      const sent=[];
      Object.defineProperty(process,'connected',{value:true});
      process.send=(frame,callback)=>{sent.push(frame);callback?.();return true;};
      process.chdir=()=>{};
      const dead={url:'http://127.0.0.1:4101',secret:'a'.repeat(64)}, live={url:'http://127.0.0.1:4102',secret:'b'.repeat(64)};
      const frame=endpoint=>({type:'mediflow-local-voice-endpoint',url:endpoint?.url??null,secret:endpoint?.secret??null});
      const start=async()=>{
        Object.assign(process.env,{MEDIFLOW_WEB_OWNER_GATE:'synthetic',MEDIFLOW_LOCAL_VOICE_URL:dead.url,MEDIFLOW_LOCAL_VOICE_SECRET:dead.secret});
        globalThis.serverStarted=undefined;sent.length=0;
        return startSourceRuntime('web');
      };
      let runtime=start();
      process.emit('message',frame(live));
      process.emit('message',{type:'mediflow-web-owner-start',nonce:'synthetic'});
      await runtime;
      assert.equal(globalThis.serverStarted,true);
      assert.equal(process.env.MEDIFLOW_LOCAL_VOICE_URL,live.url,'update sent during the owner gate was lost');
      runtime=start();
      assert.deepEqual(sent,[{type:'mediflow-local-voice-endpoint-request'}],'the Web never asked for the current address');
      process.emit('message',frame(null));
      process.emit('message',{type:'mediflow-web-owner-start',nonce:'synthetic'});
      await runtime;
      assert.equal(process.env.MEDIFLOW_LOCAL_VOICE_URL,undefined,'the Web kept the address of a fallen service');
      assert.deepEqual(process.listeners('message').map(listener=>listener.name),['localVoiceEndpointFrame']);
      console.log('ok');
    `], {encoding:'utf8',timeout:10000});
    assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('launcher keeps the iPhone proxy on only while the Web is in home-base mode and stops it with MediFlow', { skip: process.platform === 'win32' ? 'openssl non garantito su Windows' : false, timeout: 60_000 }, async t => {
    const tlsPort = await reservedNonEphemeralPort();
    const f = await ordinaryLauncherFixture(t, 'web', [], true, true, { MEDIFLOW_TLS_PORT: String(tlsPort), MEDIFLOW_LOCAL_API_TOKEN: 'unused-shell-token' });
    writeFileSync(path.join(f.data, 'local-api-token'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    await f.until(() => f.output().includes('Pronto:'));
    const receipt = JSON.parse(readFileSync(launcherReceiptFile(f.stateFiles.lockDirectory)));
    const state = async () => (await fetch(new URL('state', receipt.choiceUrl))).json();
    const settle = async predicate => { for (let i = 0; i < 200; i++) { const value = await state(); if (predicate(value)) return value; await new Promise(r => setTimeout(r, 50)); } assert.fail(JSON.stringify(await state()) + f.output()); };
    const off = await settle(value => value.lan.state === 'off');
    assert.deepEqual(off.services.find(row => row.id === 'lan'), { id: 'lan', title: 'iPhone e iPad', detail: 'Spento. Nessun dispositivo abbinato. Si accende con «Abilita home-base» nelle Impostazioni.', ready: false });
    assert.equal(existsSync(path.join(f.data, 'runtime-status.json')), false);
    assert.ok(!f.observations().some(event => event.type === 'lan-proxy-created'));

    writeFileSync(path.join(f.data, 'fixture-network-mode'), 'network-home-base');
    const on = await settle(value => value.lan.state === 'on');
    assert.equal(on.lan.port, tlsPort);
    assert.match(on.services.find(row => row.id === 'lan').detail, /^Acceso\. Nessun dispositivo abbinato\./u);
    const { readPairingAddress } = await import('../lib/network-pairing-address.mjs');
    const expectedBindHost = await readPairingAddress('0.0.0.0');
    const published = JSON.parse(readFileSync(path.join(f.data, 'runtime-status.json'), 'utf8'));
    assert.equal(published.port, tlsPort);
    assert.equal(published.bindHost, expectedBindHost);
    assert.equal(published.loopbackProbe, true);
    const announcement = process.platform === 'darwin' ? observeBonjourService(t, published.tlsPin) : null;
    await announcement?.waitFor(true, 'first home-base start');
    const forwarded = await new Promise((resolve, reject) => {
        const request = https.request({ host: '127.0.0.1', port: tlsPort, path: '/api/auth/check', rejectUnauthorized: false }, response => {
            response.resume(); resolve({ status: response.statusCode, pin: response.socket.getPeerCertificate().fingerprint256.replaceAll(':', '').toLowerCase() });
        });
        request.once('error', reject); request.end();
    });
    assert.deepEqual(forwarded, { status: 200, pin: published.tlsPin });

    writeFileSync(path.join(f.data, 'fixture-paired-activity'), JSON.stringify({ pairedClientCount: 2, lastContactAt: null }));
    const withoutContact = await settle(value => value.lan.pairedClientCount === 2);
    assert.match(withoutContact.services.find(row => row.id === 'lan').detail, /2 dispositivi abbinati\. Nessun contatto da questo avvio\./u);
    const lastContactAt = '2026-11-29T09:01:00.000Z';
    writeFileSync(path.join(f.data, 'fixture-paired-activity'), JSON.stringify({ pairedClientCount: 2, lastContactAt }));
    const paired = await settle(value => value.lan.lastContactAt === lastContactAt);
    const displayedContact = new Date(lastContactAt).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' });
    assert.ok(paired.services.find(row => row.id === 'lan').detail.startsWith(`Acceso. 2 dispositivi abbinati. Ultimo contatto: ${displayedContact}.`));
    writeFileSync(path.join(f.data, 'fixture-network-mode'), 'local-only');
    await announcement?.waitFor(false, 'switch to local-only');
    const stopped = await settle(value => value.lan.state === 'off');
    assert.ok(stopped.services.find(row => row.id === 'lan').detail.startsWith(`Spento. 2 dispositivi abbinati. Ultimo contatto: ${displayedContact}.`));
    assert.equal(existsSync(path.join(f.data, 'runtime-status.json')), false);
    writeFileSync(path.join(f.data, 'fixture-network-mode'), 'network-home-base');
    await settle(value => value.lan.state === 'on');
    await announcement?.waitFor(true, 'second home-base start');
    const created = f.observations().filter(event => event.type === 'lan-proxy-created').map(event => event.pid);
    assert.equal(created.length, 2);
    const stop = new URL('stop', receipt.choiceUrl);
    assert.equal((await fetch(stop, { method: 'POST', headers: { Origin: stop.origin, 'Content-Type': 'application/json' }, body: '{}' })).status, 200);
    await f.closed;
    await announcement?.waitFor(false, 'launcher shutdown');
    for (const pid of created) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `proxy ${pid} still running`);
    assert.equal(existsSync(path.join(f.data, 'runtime-status.json')), false);
    assert.equal(existsSync(path.join(f.data, 'local-api-tls-proxy.pid')), false);
});

test('the iPhone proxy ends and frees its port when the launcher that started it is killed', { skip: spawnSync('openssl', ['version'], { windowsHide: true }).error ? 'openssl non disponibile' : false, timeout: 60_000 }, async t => {
    const data = mkdtempSync(path.join(tmpdir(), 'mediflow-lan-orphan-'));
    t.after(() => rmSync(data, { recursive: true, force: true }));
    const parent = spawn(process.execPath, ['--input-type=module', '-e', `
        const { startLanProxy } = await import(${JSON.stringify(pathToFileURL(path.join(repoRoot, 'scripts/launcher-lan-proxy.mjs')).href)});
        const proxy = await startLanProxy({ root: ${JSON.stringify(repoRoot)}, dataDir: ${JSON.stringify(data)}, target: 'http://127.0.0.1:9', port: 0, bindHost: '127.0.0.1' });
        process.stdout.write(JSON.stringify({ pid: proxy.pid, port: proxy.port }) + '\\n');
        setInterval(() => {}, 60_000);
    `], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    t.after(() => { if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL'); });
    let output = '', errors = '';
    parent.stderr.on('data', chunk => { errors += chunk; });
    const { pid, port } = await new Promise((resolve, reject) => {
        parent.stdout.on('data', chunk => { output += chunk; if (output.includes('\n')) resolve(JSON.parse(output)); });
        parent.once('exit', code => reject(new Error(`launcher exited ${code}: ${errors}`)));
    });
    t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch {} });
    const accepts = () => new Promise(resolve => {
        const socket = net.connect({ host: '127.0.0.1', port });
        socket.once('connect', () => { socket.destroy(); resolve(true); });
        socket.once('error', () => resolve(false));
    });
    const alive = () => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
    assert.equal(await accepts(), true);
    const exited = once(parent, 'exit');
    parent.kill('SIGKILL');
    await exited;
    const deadline = Date.now() + 15_000;
    while ((alive() || await accepts()) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(alive(), false, `proxy ${pid} still running after its launcher was killed`);
    assert.equal(await accepts(), false, `port ${port} still accepts connections`);
});

test('Bonjour advertises the actual TLS address and withdraws it when the proxy stops or dies', { skip: process.platform !== 'darwin', timeout: 30_000 }, async t => {
    const { startLanProxy } = await import('./launcher-lan-proxy.mjs');
    const { readPairingAddress } = await import('../lib/network-pairing-address.mjs');
    const bindHost = await readPairingAddress('0.0.0.0');
    assert.ok(bindHost);
    const dataDir = mkdtempSync(path.join(tmpdir(), 'mediflow-bonjour-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const type = '_mediflow-homebase._tcp';
    const browse = spawn('/usr/bin/dns-sd', ['-B', type, 'local.']);
    t.after(() => browse.kill());
    let events = '';
    browse.stdout.on('data', chunk => { events += chunk; });

    async function waitFor(predicate, describe) {
        const deadline = Date.now() + 5000;
        while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
        assert.ok(predicate(), describe());
    }

    for (const stop of [proxy => proxy.stop(), async proxy => { process.kill(proxy.pid, 'SIGKILL'); await proxy.exited; }]) {
        const proxy = await startLanProxy({ root: repoRoot, dataDir, target: 'http://127.0.0.1:9', port: 0, bindHost });
        t.after(() => proxy.stop());
        const suffix = proxy.pin.slice(0, 12);
        const name = `MediFlow ${suffix}`;
        const host = `mediflow-${suffix}.local.`;
        const hasEvent = event => events.split('\n').some(line => line.includes(` ${event} `) && line.trimEnd().endsWith(` ${name}`));
        await waitFor(() => hasEvent('Add'), () => `Missing service ${name}\n${events}`);
        const resolve = spawn('/usr/bin/dns-sd', ['-L', name, type, 'local.']);
        t.after(() => resolve.kill());
        let service = '';
        resolve.stdout.on('data', chunk => { service += chunk; });
        await waitFor(() => service.includes(`${host}:${proxy.port}`) && service.includes(`pin=${proxy.pin}`), () => service);
        const lookup = spawn('/usr/bin/dns-sd', ['-G', 'v4', host]);
        t.after(() => lookup.kill());
        let address = '';
        lookup.stdout.on('data', chunk => { address += chunk; });
        await waitFor(() => address.includes(` ${bindHost} `), () => address);
        resolve.kill();
        lookup.kill();
        await stop(proxy);
        await waitFor(() => hasEvent('Rmv'), () => `Service ${name} still advertised\n${events}`);
        events = '';
    }
});

test('LAN proxy controller terminates an orphan proxy when archive is local-only and cleans stale files', { skip: process.platform === 'win32' || spawnSync('openssl', ['version'], { windowsHide: true }).error ? 'openssl non disponibile' : false, timeout: 30_000 }, async t => {
    const { startLanProxy, createLanProxyController } = await import('./launcher-lan-proxy.mjs');
    const data = mkdtempSync(path.join(tmpdir(), 'mediflow-lan-orphan-local-'));
    t.after(() => rmSync(data, { recursive: true, force: true }));
    const orphan = await startLanProxy({ root: repoRoot, dataDir: data, target: 'http://127.0.0.1:9', port: 0, bindHost: '127.0.0.1' });
    t.after(async () => { await orphan.stop(); });
    const controller = createLanProxyController({
        root: repoRoot,
        dataDir: data,
        port: orphan.port,
        readOverview: async () => ({ operatingMode: 'local-only', pairedClientCount: 0, lastContactAt: null }),
    });
    await controller.follow('http://127.0.0.1:9');
    assert.deepEqual(controller.status(), { state: 'off', pairedClientCount: 0, lastContactAt: null, port: null, reason: null });
    assert.throws(() => process.kill(orphan.pid, 0), { code: 'ESRCH' });
    assert.equal(existsSync(path.join(data, 'runtime-status.json')), false);
    assert.equal(existsSync(path.join(data, 'local-api-tls-proxy.pid')), false);
});

test('LAN proxy controller re-syncs and stops the proxy if mode switches to local-only while busy', async () => {
    const { createLanProxyController } = await import('./launcher-lan-proxy.mjs');
    const data = mkdtempSync(path.join(tmpdir(), 'mediflow-lan-race-'));
    try {
        let mode = 'network-home-base';
        let releaseStart;
        const startGate = new Promise(resolve => { releaseStart = resolve; });
        let stopCalled = 0;
        const controller = createLanProxyController({
            root: repoRoot,
            dataDir: data,
            port: 0,
            readOverview: async () => ({ operatingMode: mode, pairedClientCount: 0, lastContactAt: null }),
            start: async () => {
                await startGate;
                return { port: 43443, pin: 'a'.repeat(64), pid: 999999, exited: new Promise(() => {}), stop: async () => { stopCalled += 1; } };
            },
        });
        const firstFollow = controller.follow('http://127.0.0.1:9');
        await new Promise(resolve => setTimeout(resolve, 20));
        mode = 'local-only';
        const refreshDuringBusy = controller.refresh();
        releaseStart();
        await Promise.all([firstFollow, refreshDuringBusy]);
        assert.deepEqual(controller.status(), { state: 'off', pairedClientCount: 0, lastContactAt: null, port: null, reason: null });
        assert.equal(controller.pid(), null);
        assert.equal(stopCalled, 1);
    } finally {
        rmSync(data, { recursive: true, force: true });
    }
});

test('LAN proxy controller moves listening address on network change and stays off with clean status when no network exists', async () => {
    const { createLanProxyController } = await import('./launcher-lan-proxy.mjs');
    const { launcherServices } = await import('./mediflow-launcher-page.mjs');
    const data = mkdtempSync(path.join(tmpdir(), 'mediflow-lan-switch-'));
    try {
        let currentAddress = '172.20.10.3';
        const startedHosts = [];
        const stoppedHosts = [];
        const controller = createLanProxyController({
            root: repoRoot,
            dataDir: data,
            port: 3443,
            readOverview: async () => ({ operatingMode: 'network-home-base', pairedClientCount: 0, lastContactAt: null }),
            resolveBindHost: async () => currentAddress,
            start: async ({ bindHost }) => {
                startedHosts.push(bindHost);
                return {
                    port: 3443,
                    bindHost,
                    pin: 'a'.repeat(64),
                    pid: 999000 + startedHosts.length,
                    exited: new Promise(() => {}),
                    stop: async () => { stoppedHosts.push(bindHost); },
                };
            },
        });

        await controller.follow('http://127.0.0.1:9');
        assert.deepEqual(startedHosts, ['172.20.10.3']);
        assert.deepEqual(stoppedHosts, []);
        assert.deepEqual(controller.status(), { state: 'on', pairedClientCount: 0, lastContactAt: null, port: 3443, reason: null });

        currentAddress = '192.168.1.44';
        await controller.refresh();
        assert.deepEqual(startedHosts, ['172.20.10.3', '192.168.1.44']);
        assert.deepEqual(stoppedHosts, ['172.20.10.3']);
        assert.deepEqual(controller.status(), { state: 'on', pairedClientCount: 0, lastContactAt: null, port: 3443, reason: null });

        currentAddress = null;
        await controller.refresh();
        assert.deepEqual(stoppedHosts, ['172.20.10.3', '192.168.1.44']);
        assert.deepEqual(controller.status(), { state: 'off', pairedClientCount: 0, lastContactAt: null, port: null, reason: 'no-network' });
        assert.deepEqual(
            launcherServices({ lan: controller.status(), lanPort: 3443 }).find(row => row.id === 'lan'),
            { id: 'lan', title: 'iPhone e iPad', detail: 'Spento: nessuna rete disponibile. Nessun dispositivo abbinato.', ready: false },
        );

        currentAddress = '10.0.0.15';
        await controller.refresh();
        assert.deepEqual(startedHosts, ['172.20.10.3', '192.168.1.44', '10.0.0.15']);
        assert.deepEqual(controller.status(), { state: 'on', pairedClientCount: 0, lastContactAt: null, port: 3443, reason: null });
    } finally {
        rmSync(data, { recursive: true, force: true });
    }
});

test('a paired phone keeps its connection while MediFlow answers slowly', async t => {
    const { createLanProxyController } = await import('./launcher-lan-proxy.mjs');
    const dataDir = mkdtempSync(path.join(tmpdir(), 'mediflow-proxy-steady-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const home = { operatingMode: 'network-home-base', pairedClientCount: 1, lastContactAt: null };
    const events = [];
    let read = async () => home;
    let address = '192.0.2.11';
    const lan = createLanProxyController({
        root: repoRoot, dataDir,
        readOverview: () => read(),
        resolveBindHost: async () => address,
        start: async ({ bindHost, port }) => {
            events.push('start ' + bindHost);
            return { port, bindHost, pid: 999999, exited: new Promise(() => {}), stop: async () => { events.push('stop ' + bindHost); } };
        },
    });
    await lan.follow('http://127.0.0.1:9');
    for (const slow of [async () => null, async () => { throw new DOMException('timeout', 'TimeoutError'); }]) {
        read = slow;
        await lan.refresh();
        assert.deepEqual(lan.status(), { state: 'on', pairedClientCount: 1, lastContactAt: null, port: 3443, reason: null });
    }
    read = async () => home;
    await lan.refresh();
    assert.deepEqual(events, ['start 192.0.2.11']);
    read = async () => ({ ...home, operatingMode: 'local-only' });
    await lan.refresh();
    assert.deepEqual(events, ['start 192.0.2.11', 'stop 192.0.2.11']);
    assert.equal(lan.status().state, 'off');
    read = async () => null;
    await lan.follow('http://127.0.0.1:9');
    assert.equal(lan.status().state, 'unknown');
    assert.equal(events.length, 2);
    read = async () => home;
    await lan.refresh();
    read = async () => null;
    address = '192.0.2.12';
    await lan.refresh();
    assert.deepEqual(events.slice(2), ['start 192.0.2.11', 'stop 192.0.2.11', 'start 192.0.2.12']);
    assert.deepEqual(lan.status(), { state: 'on', pairedClientCount: 1, lastContactAt: null, port: 3443, reason: null });
    address = null;
    await lan.refresh();
    assert.deepEqual(events.slice(5), ['stop 192.0.2.12']);
    assert.equal(lan.status().reason, 'no-network');
    address = '192.0.2.12';
    await lan.refresh();
    assert.equal(lan.status().state, 'unknown');
    assert.equal(events.length, 6);
    await lan.detach();
});

test('a move that fails to start is tried again while MediFlow answers slowly', async t => {
    const { createLanProxyController } = await import('./launcher-lan-proxy.mjs');
    const dataDir = mkdtempSync(path.join(tmpdir(), 'mediflow-proxy-retry-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const events = [];
    const home = { operatingMode: 'network-home-base', pairedClientCount: 1, lastContactAt: null };
    let read = async () => home;
    let address = '192.0.2.11';
    let failing = false;
    const lan = createLanProxyController({
        root: repoRoot, dataDir,
        readOverview: () => read(),
        resolveBindHost: async () => address,
        start: async ({ bindHost, port, target }) => {
            events.push((failing ? 'fail ' : 'start ') + bindHost + ' ' + target);
            if (failing) throw new Error('timeout');
            return { port, bindHost, exited: new Promise(() => {}), stop: async () => { events.push('stop ' + bindHost); } };
        },
    });
    await lan.follow('mediflow');
    read = async () => null;
    address = '192.0.2.12';
    failing = true;
    await lan.refresh();
    assert.equal(lan.status().state, 'error');
    failing = false;
    await lan.refresh();
    assert.deepEqual(events, ['start 192.0.2.11 mediflow', 'stop 192.0.2.11', 'fail 192.0.2.12 mediflow', 'start 192.0.2.12 mediflow']);
    assert.equal(lan.status().state, 'on');
    const slow = Promise.withResolvers();
    read = () => slow.promise;
    const refreshed = lan.refresh();
    address = '192.0.2.13';
    const detached = lan.detach();
    slow.resolve(home);
    await Promise.all([refreshed, detached]);
    assert.deepEqual(events.slice(4), ['stop 192.0.2.12']);
    read = async () => home;
    await lan.follow('mediflow');
    await lan.detach();
    read = async () => null;
    await lan.follow('mediflow');
    assert.deepEqual(events.slice(5), ['start 192.0.2.13 mediflow', 'stop 192.0.2.13']);
    assert.equal(lan.status().state, 'unknown');
});

test('home-base interface changes retire the listener before publishing its successor', async t => {
    const { createLanProxyController } = await import('./launcher-lan-proxy.mjs');
    const dataDir = mkdtempSync(path.join(tmpdir(), 'mediflow-proxy-handoff-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const events = [];
    let address = '192.0.2.11';
    let mode = 'network-home-base';
    const stopping = Promise.withResolvers();
    const release = Promise.withResolvers();
    const lan = createLanProxyController({
        root: repoRoot, dataDir, resolveBindHost: async () => address,
        readOverview: async () => ({ operatingMode: mode, pairedClientCount: 0, lastContactAt: null, hasPairedClients: false }),
        start: async ({ bindHost, port }) => {
            events.push('start ' + bindHost);
            const exited = Promise.withResolvers();
            return { port, bindHost, exited: exited.promise, stop: async () => {
                if (bindHost === '192.0.2.11') {
                    stopping.resolve();
                    await release.promise;
                }
                events.push('stop ' + bindHost);
                exited.resolve();
            } };
        },
    });
    await lan.follow('http://127.0.0.1:3000');
    address = '192.0.2.12';
    const changed = lan.refresh();
    try {
        await stopping.promise;
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(events, ['start 192.0.2.11']);
    } finally {
        release.resolve();
        await changed;
    }
    assert.deepEqual(events, ['start 192.0.2.11', 'stop 192.0.2.11', 'start 192.0.2.12']);
    address = null;
    await lan.refresh();
    assert.deepEqual(events.slice(3), ['stop 192.0.2.12']);
    assert.equal(lan.status().state, 'off');
    address = '192.0.2.13';
    await lan.refresh();
    mode = 'local-only';
    await lan.refresh();
    assert.deepEqual(events.slice(4), ['start 192.0.2.13', 'stop 192.0.2.13']);
    assert.equal(lan.status().port, null);
    await lan.detach();
});

function observeBonjourService(t, pin) {
    const serviceName = `MediFlow ${pin.slice(0, 12)}`;
    const browser = spawn('/usr/bin/dns-sd', ['-B', '_mediflow-homebase._tcp', 'local.']);
    const closed = once(browser, 'close');
    t.after(async () => {
        browser.kill();
        await closed;
    });
    const interfaces = new Set();
    let remainder = '';
    browser.stdout.setEncoding('utf8');
    browser.stdout.on('data', chunk => {
        const lines = (remainder + chunk).split('\n');
        remainder = lines.pop();
        for (const line of lines) {
            const [, action, , iface, , , ...name] = line.trim().split(/\s+/u);
            if (name.join(' ') !== serviceName) continue;
            if (action === 'Add') interfaces.add(iface);
            if (action === 'Rmv') interfaces.delete(iface);
        }
    });
    return {
        async waitFor(present, phase) {
            const deadline = Date.now() + 10_000;
            while ((interfaces.size > 0) !== present && Date.now() < deadline) {
                assert.equal(browser.exitCode, null, 'Bonjour observer exited');
                assert.equal(browser.signalCode, null, 'Bonjour observer stopped');
                await new Promise(resolve => setTimeout(resolve, 25));
            }
            assert.equal(interfaces.size > 0, present, `Bonjour visibility after ${phase}`);
        },
    };
}

test('la cartella per le chat richiede lo stesso archivio e la versione Web attiva, senza aprire una seconda istanza', async t => {
    const { requireChatLauncher } = await import('./mediflow.mjs');
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-chat ')));
    const directory = path.join(root, 'lock');
    const identity = { checkoutPath: root, sourceFingerprint: 'main@abc123:clean' };
    const dataDir = path.join(root, 'data');
    const check = () => requireChatLauncher(directory, identity, dataDir);
    t.after(() => rmSync(root, { force: true, recursive: true }));
    assert.throws(() => parseArguments(['--prepara-chat', '--scelta', 'web']));
    if (process.platform === 'darwin') assert.equal(parseArguments(['--prepara-chat']).prepareChat, true);
    await assert.rejects(check(), /Apri MediFlow/u);
    assert.equal(existsSync(directory), false);
    const owner = claimLauncher(directory, identity);
    const web = createHttpServer((request, response) => {
        assert.equal(request.url, '/api/system/revision');
        response.end(JSON.stringify({ revision: 'abc123', sourceFingerprint: identity.sourceFingerprint, fingerprint: 'runtime' }));
    });
    web.listen(0, '127.0.0.1');
    await once(web, 'listening');
    let ready = false;
    const url = 'http://127.0.0.1:' + web.address().port;
    const chooser = await createChoiceServer({ root, state: () => ({ ready, url }), choose() {}, install() {}, stop() {} });
    try {
        const receipt = { ...owner.receipt, dataDir, choiceUrl: chooser.url };
        atomicJson(owner.receiptFile, receipt);
        await assert.rejects(check(), /pagina dei pazienti/u);
        ready = true;
        await assert.rejects(requireChatLauncher(directory, identity, root), /altro archivio/u);
        await assert.rejects(requireChatLauncher(directory, { ...identity, sourceFingerprint: 'differente' }, dataDir), /sorgenti/u);
        await assert.rejects(requireChatLauncher(directory, { ...identity, checkoutPath: dataDir }, dataDir));
        await check();
        assert.deepEqual(JSON.parse(readFileSync(owner.receiptFile, 'utf8')), receipt);
        assert.equal(existsSync(dataDir), false);
    } finally {
        chooser.close();
        web.close();
        releaseLauncher(owner);
    }
});

test('the launcher rejects a stale Next installation before loading native dependencies', t => {
    const root = mkdtempSync(path.join(tmpdir(), 'synthetic-next-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const directory = path.join(root, 'node_modules', 'next');
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(root, '.nvmrc'), '24');
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ engines: { node: '>=24 <25' }, dependencies: { next: '16.4.6' } }));
    writeFileSync(path.join(directory, 'package.json'), '{"version":"16.4.5"}');
    assert.equal(checkNode(false, root).ok, true);
    assert.match(checkNode(true, root).error, /Next/);
    writeFileSync(path.join(directory, 'package.json'), '{"version":"16.4.6"}');
    assert.match(checkNode(true, root).error, /better-sqlite3|SQLite/);
    for (const version of [undefined, null, '', '  ', 16]) {
        writeFileSync(path.join(root, 'package.json'), JSON.stringify({ engines: { node: '>=24 <25' }, dependencies: { next: version } }));
        writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ version }));
        assert.match(checkNode(true, root).error, /Next/, String(version));
    }
});
