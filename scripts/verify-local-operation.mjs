import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const root = path.resolve(import.meta.dirname, '..');
const expectedJar = '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88';
const tlaReleaseUrl = 'https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function resolveTlaJar() {
    for (const candidate of [
        process.env.TLA_JAR,
        path.join(os.homedir(), '.codex/tools/tlaplus/1.7.4/tla2tools.jar'),
        path.join(process.env.MEDIFLOW_TLA_CACHE || path.join(os.homedir(), '.cache/mediflow-formal/tla/v1.7.4'), 'tla2tools.jar'),
    ]) {
        if (candidate && fs.existsSync(candidate)) {
            assert.equal(hash(fs.readFileSync(candidate)), expectedJar, 'TLC artifact differs from pinned v1.7.4 / TLC 2.19');
            return candidate;
        }
    }
    const cacheDir = process.env.MEDIFLOW_TLA_CACHE || path.join(os.homedir(), '.cache/mediflow-formal/tla/v1.7.4');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cachedJar = path.join(cacheDir, 'tla2tools.jar');
    const response = await fetch(tlaReleaseUrl, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Official TLC download failed: ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(hash(bytes), expectedJar, 'Downloaded TLC artifact differs from pinned v1.7.4 / TLC 2.19');
    fs.writeFileSync(cachedJar, bytes, { flag: 'wx' });
    return cachedJar;
}
const jar = await resolveTlaJar();
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-cu1a-verification-'));
const evidence = [];
const outputDirectory = process.env.MEDIFLOW_FORMAL_OUTPUT;
if (outputDirectory && !path.isAbsolute(outputDirectory)) throw new Error('Absolute output directory required');
function run(label, executable, args, expected, pattern) {
    const result = spawnSync(executable, args, { cwd: root, encoding: 'utf8', timeout: 60_000,
        env: { ...process.env, MEDIFLOW_DATA_DIR: path.join(owned, 'data') }, maxBuffer: 4 * 1024 * 1024 });
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    assert.equal(result.error, undefined, `${label}: execution error`);
    assert.equal(result.status, expected, `${label}: unexpected exit\n${output}`);
    assert.match(output, pattern, `${label}: semantic result missing`);
    evidence.push({ label, exitCode: result.status, expectedExitCode: expected, output });
    console.log(`${label}: PASS (exit ${result.status} expected)`);
    return output;
}
function model(label, config, expected = 0, pattern = /No error has been found/, module = 'LocalOperation') {
    const directory = path.join(owned, label); fs.mkdirSync(directory);
    fs.copyFileSync(path.join(root, 'docs/formal/local-operation/LocalOperation.tla'), path.join(directory, 'LocalOperation.tla'));
    if (module !== 'LocalOperation') fs.copyFileSync(path.join(root, `docs/formal/local-operation/${module}.tla`), path.join(directory, `${module}.tla`));
    fs.writeFileSync(path.join(directory, 'MC.cfg'), config);
    return run(label, 'java', ['-Xmx512m', '-XX:+UseParallelGC', '-cp', jar, 'tlc2.TLC', '-workers', '1', '-metadir', path.join(directory, 'states'),
        '-config', path.join(directory, 'MC.cfg'), path.join(directory, `${module}.tla`)], expected, pattern);
}
function copyCode(name) {
    const directory = path.join(owned, name); fs.mkdirSync(directory);
    for (const relative of ['lib/local-operation', 'lib/archive-generation.ts', 'lib/territorial-pack-contract.ts', 'lib/territorial-pack-store.ts', 'lib/territorial-packs.ts',
        'packages/mcp/src/local-operation-contract.ts', 'packages/mcp/src/local-operation-server.ts', 'packages/aip/src']) {
        const destination = path.join(directory, relative); fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.cpSync(path.join(root, relative), destination, { recursive: true });
    }
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(directory, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    return directory;
}
function mutation(label, relative, before, after, pattern, suite) {
    const directory = copyCode(label), target = path.join(directory, relative), source = fs.readFileSync(target, 'utf8');
    assert.equal(source.split(before).length, 2, `${label}: mutation location drift`);
    fs.writeFileSync(target, source.replace(before, after));
    run(label, process.execPath, ['scripts/run-strip-types.mjs', '--test', `--test-name-pattern=${pattern}`, path.join(directory, suite)],
        1, /Missing expected rejection|Expected values to be strictly deep-equal|Expected values to be strictly equal|observe must emit zero act POSTs|late promise\/invalidation must never read-write B/);
}
try {
    fs.mkdirSync(path.join(owned, 'data'));
    const config = fs.readFileSync(path.join(root, 'docs/formal/local-operation/MC.cfg'), 'utf8');
    const originalHashes = new Map();
    const coveragePath = path.join(root, 'docs/formal/local-operation/coverage.json');
    if (fs.existsSync(coveragePath)) {
        const coverage = JSON.parse(fs.readFileSync(coveragePath, 'utf8'));
        for (const [file, digest] of Object.entries(coverage.files)) assert.equal(hash(fs.readFileSync(path.join(root, file))), digest, `Review model mapping before advancing ${file}`);
        for (const file of [...Object.keys(coverage.files), ...coverage.verificationInputs]) originalHashes.set(file, hash(fs.readFileSync(path.join(root, file))));
    }
    model('baseline', config);
    model('model-mutant', config.replace('UnsafePreparation = FALSE', 'UnsafePreparation = TRUE'), 12, /Invariant NoUnreconciledPreparation is violated/);
    const invariants = 'NoRepeatedAct NoUnreconciledPreparation ConfirmedHasReceipt NoEffectBeforeDispatch NoDispatchBeforeMarker';
    const automaticConfig = config.replace(invariants, 'NoAutomaticWitness');
    function assertAutomaticTrace(output) {
        const states = output.match(/State \d+:[\s\S]*?(?=\nState \d+:|$)/g) ?? [];
        assert.ok(states.some(state => /recorded = TRUE/.test(state) && /manual = FALSE/.test(state)
            && /actCount = 1/.test(state)), 'automatic trace missing');
        assert.match(output, /<Dispatch /, 'automatic trace must dispatch after Begin');
    }
    assertAutomaticTrace(model('automatic-witness', automaticConfig, 12, /Invariant NoAutomaticWitness is violated/));
    const manualTrace = model('manual-witness', config.replace(invariants, 'NoManualWitness'), 12, /Invariant NoManualWitness is violated/);
    assert.match(manualTrace, /manual = TRUE/);
    const unreachable = model('automatic-unreachable', automaticConfig.replace('AutomaticEnabled = TRUE', 'AutomaticEnabled = FALSE'));
    assert.throws(() => assertAutomaticTrace(unreachable), /automatic trace missing/);
    console.log('automatic-unreachable: witness validator rejects the unreachable automatic branch');
    model('dispatch-before-marker-mutant', config.replace('UnsafeDispatch = FALSE', 'UnsafeDispatch = TRUE'), 12, /Invariant NoDispatchBeforeMarker is violated/);
    const compactionConfig = fs.readFileSync(path.join(root, 'docs/formal/local-operation/MCCompaction.cfg'), 'utf8');
    const compactionInvariants = 'NoRepeatedAct NoForgottenConfirmation NoTerminalReopen NoFalseCompletion CoreSafety';
    const compaction = (label, cfg, expected, pattern) => model(label, cfg, expected, pattern, 'CompactingLocalOperation');
    compaction('compaction-baseline', compactionConfig);
    const replay = compaction('compaction-without-memory', compactionConfig
        .replace('ForgetCompleted = FALSE', 'ForgetCompleted = TRUE')
        .replace(compactionInvariants, 'NoRepeatedAct'), 12, /Invariant NoRepeatedAct is violated/);
    assert.match(replay, /totalActCount = 2/, 'negative control must repeat the observable act');
    assert.match(replay, /<CompactConfirmed /);
    assert.match(replay, /<CreateSameId /);
    const witness = compaction('compaction-restart-witness', compactionConfig.replace(compactionInvariants, 'NoCompactWitness'),
        12, /Invariant NoCompactWitness is violated/);
    assert.match(witness, /<CompactConfirmed [\s\S]*<Crash [\s\S]*<Restart [\s\S]*<RejectCompletedId /);
    assert.match(witness, /restartedAfterCompact = TRUE/);
    assert.match(witness, /replayDenied = TRUE/);
    assert.match(witness, /totalActCount = 1/);
    mutation('runtime-request-authority-mutant', 'lib/local-operation/service.ts',
        'authorizeRequest(destination) {', 'authorizeRequest(destination) { return;',
        'CU R1: observe', 'lib/local-operation/review-regressions.test.ts');
    mutation('runtime-identity-mutant', 'lib/local-operation/service.ts',
        "function assertIdentity(current: LocalOperationRecord, plan: Readonly<LocalOperationPlan>) {",
        "function assertIdentity(current: LocalOperationRecord, plan: Readonly<LocalOperationPlan>) { return;",
        'CU R2: identità immutabile', 'lib/local-operation/review-regressions.test.ts');
    mutation('runtime-origin-mutant', 'lib/local-operation/host.ts',
        'return Object.freeze({ assertCurrent() {', 'return Object.freeze({ assertCurrent() { return;',
        'CU R3:', 'lib/local-operation/review-regressions.test.ts');
    mutation('runtime-approval-expiry-mutant', 'lib/local-operation/service.ts',
        'permit.approvalExpiresAt <= ports.now() || ', '',
        'CU R5:', 'lib/local-operation/approval-expiry.test.ts');
    mutation('runtime-recovery-mutant', 'lib/local-operation/service.ts',
        "if (current.effectPossible) throw new LocalOperationError('reconciliation_required');", 'if (false) throw new Error();',
        'risposta persa, riavvio', 'lib/local-operation/service.test.ts');
    mutation('runtime-session-mutant', 'lib/local-operation/service.ts', 'contextKey(context) !== binding.context', 'false',
        'capability vincolata al contesto', 'lib/local-operation/service.test.ts');
    mutation('wire-mutant', 'packages/mcp/src/local-operation-server.ts',
        'const response = localOperationResultSchema.safeParse(await port.request(input.data.arguments));',
        'const response = { success: true, data: await port.request(input.data.arguments) };',
        'metadati, errori', 'lib/local-operation/wire.test.ts');
    run('runtime-restored', process.execPath, ['scripts/run-strip-types.mjs', '--test',
        'lib/local-operation/local-operation.test.ts', 'lib/local-operation/service.test.ts', 'lib/local-operation/wire.test.ts',
        'lib/local-operation/host.test.ts', 'lib/local-operation/review-regressions.test.ts',
        'lib/local-operation/approval-expiry.test.ts', 'lib/local-operation/journal-history.test.ts'], 0, /fail 0/);
    model('model-restored', config);
    for (const [file, digest] of originalHashes) assert.equal(hash(fs.readFileSync(path.join(root, file))), digest, `Original changed during verification: ${file}`);
    if (outputDirectory) {
        fs.mkdirSync(outputDirectory, { recursive: true });
        fs.writeFileSync(path.join(outputDirectory, 'result.json'), JSON.stringify({ tool: 'TLC 2.19 (v1.7.4)', jarSha256: expectedJar,
            at: new Date().toISOString(), restoredHashes: Object.fromEntries(originalHashes), automaticUnreachableRejected: true, results: evidence }, null, 2));
    }
} finally { fs.rmSync(owned, { recursive: true, force: true }); }
