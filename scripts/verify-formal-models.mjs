#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyCoverageHashes } from './check-formal-coverage.mjs';

const ROOT = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const TLA_RELEASE = 'v1.7.4';
const TLA_URL = 'https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar';
const TLA_SHA256 = '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function externalDirectory(directory) {
    fs.mkdirSync(directory, { recursive: true });
    const real = fs.realpathSync(directory);
    for (const forbidden of [ROOT, path.join(os.homedir(), 'Documents'), path.join(os.homedir(), 'Desktop')]) {
        if (real === forbidden || real.startsWith(forbidden + path.sep)) {
            throw new Error(`Formal artifacts must stay outside the repository and synchronized folders: ${real}`);
        }
    }
    return real;
}

async function resolveTlaJar() {
    for (const candidate of [
        process.env.TLA_JAR,
        path.join(os.homedir(), '.codex/tools/tlaplus/1.7.4/tla2tools.jar'),
        path.join(process.env.MEDIFLOW_TLA_CACHE || path.join(os.homedir(), '.cache/mediflow-formal/tla', TLA_RELEASE), 'tla2tools.jar'),
    ]) {
        if (candidate && fs.existsSync(candidate)) {
            if (sha256(fs.readFileSync(candidate)) !== TLA_SHA256) {
                throw new Error(`TLC jar hash mismatch at ${candidate}; expected pinned v1.7.4 / TLC 2.19`);
            }
            return candidate;
        }
    }
    const cacheDir = externalDirectory(process.env.MEDIFLOW_TLA_CACHE || path.join(os.homedir(), '.cache/mediflow-formal/tla', TLA_RELEASE));
    const cachedJar = path.join(cacheDir, 'tla2tools.jar');
    const response = await fetch(TLA_URL, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Official TLC download failed: ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (sha256(bytes) !== TLA_SHA256) throw new Error('Downloaded TLC jar hash mismatch');
    fs.writeFileSync(cachedJar, bytes, { flag: 'wx' });
    return cachedJar;
}

function runCommand(outputDir, name, executable, args, expected, env = {}) {
    const started = performance.now();
    const res = spawnSync(executable, args, {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 120_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ...env, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' },
    });
    const log = `${res.stdout || ''}${res.stderr || ''}`;
    fs.writeFileSync(path.join(outputDir, `${name}.log`), log);
    if (res.error || !expected(res.status, log)) {
        process.stderr.write(`${log.slice(-8000)}\n`);
        throw new Error(`${name} failed (exit ${res.status}, ${res.error?.message || 'unexpected outcome'}). Log: ${path.join(outputDir, `${name}.log`)}`);
    }
    const counts = /([\d,]+) states generated, ([\d,]+) distinct states found, ([\d,]+) states left on queue/.exec(log);
    const elapsedMs = Math.round(performance.now() - started);
    console.log(`${name}: PASS (${elapsedMs} ms${counts ? `, ${counts[2]} distinct states` : ''})`);
    return log;
}

function runTlc(jar, outputDir, name, { modelDir, tlaFile, configText, deadlock = true, expectViolation = null }) {
    const work = path.join(outputDir, name);
    fs.mkdirSync(work, { recursive: true });
    const targetTla = path.join(work, tlaFile);
    const targetCfg = path.join(work, 'MC.cfg');
    fs.copyFileSync(path.join(modelDir, tlaFile), targetTla);
    fs.writeFileSync(targetCfg, configText);
    const args = [
        '-XX:+UseParallelGC', '-Xmx512m', '-cp', jar, 'tlc2.TLC',
        '-workers', '1', '-seed', '1', '-metadir', path.join(work, 'states'),
        ...(deadlock ? [] : ['-deadlock']),
        '-config', targetCfg, targetTla,
    ];
    return runCommand(outputDir, name, process.env.JAVA || 'java', args, (status, log) => {
        if (expectViolation) {
            if (expectViolation === 'deadlock') return status === 11 && log.includes('Error: Deadlock reached.') && log.includes('The behavior up to this point is:');
            if (expectViolation === 'stuttering') return status === 13 && log.includes('Error: Temporal properties were violated.') && /^State \d+: Stuttering$/m.test(log);
            const isInvariant = log.includes(`Invariant ${expectViolation} is violated.`);
            const isProperty = log.includes(`Action property ${expectViolation} is violated.`);
            const expectedStatus = isProperty ? 13 : 12;
            return status === expectedStatus && (isInvariant || isProperty) && log.includes('The behavior up to this point is:');
        }
        return status === 0 && log.includes('Model checking completed. No error has been found.') && /0 states left on queue/.test(log);
    });
}

function verifyCassetteModels(jar, outputDir, dataDir) {
    checkModel(jar, outputDir, 'cassette-review-expiry', 'CassetteReviewExpiry', [
        ['RequireCurrentForReview = FALSE', 'RequireCurrentForReview = TRUE', 'ExplicitReviewSurvives'],
        ['CheckReviewAuthority = TRUE', 'CheckReviewAuthority = FALSE', 'QualifiedReviewOnly'],
        ['CheckDepositTerm = TRUE', 'CheckDepositTerm = FALSE', 'NoExpiredDeposit'],
        ['RequireActiveForReview = FALSE', 'RequireActiveForReview = TRUE', 'DisconnectedReviewSurvives'],
        ['CheckDepositAgent = TRUE', 'CheckDepositAgent = FALSE', 'NoRevokedDeposit'],
    ], ['NoExpiredReviewWitness', 'NoDisconnectedReviewWitness', 'NoLiveDepositWitness']);
    checkModel(jar, outputDir, 'cassette-deposit-revision', 'CassetteDepositRevision', [
        ['Increment = 1', 'Increment = 2', 'OneRevisionPerItem'],
        ['CheckRevision = TRUE', 'CheckRevision = FALSE', 'StaleDeliveryInert'],
        ['CheckOpen = TRUE', 'CheckOpen = FALSE', 'ClosedCassetteFrozen'],
    ], ['NoStaleWitness', 'NoClosedWitness', 'NoTwoDepositsWitness']);
    const cases = [
        { name: 'cassette-review-expiry', file: 'lib/agent-visit-application.test.ts',
            title: 'natural expiry preserves explicit review of a closed deposit without restoring agent writes',
            anchor: '|| cassette.modifiedAt >= mandate.expiresAt', replacement: '|| cassette.modifiedAt >= mandate.expiresAt || Date.now() >= mandate.expiresAt',
            assertion: 'explicit physician review survives natural expiry' },
        { name: 'cassette-review-disconnect', file: 'lib/agent-visit-application.test.ts',
            title: 'disconnect preserves physician review of completed initial and renewed deposits',
            anchor: 'client.revokedAt !== null && closed.at > client.revokedAt', replacement: 'client.revokedAt !== null',
            assertion: 'explicit physician review survives disconnect' },
        { name: 'cassette-deposit-revision', file: 'lib/agent-cassette-store.test.ts',
            title: 'queued deliveries conserve revision, deposited items and audit across close',
            anchor: 'items_ciphertext=?,revision=revision+1', replacement: 'items_ciphertext=?,revision=revision+2',
            assertion: 'one deposited item advances exactly one revision' },
    ];
    for (const proof of cases) {
        checkRuntimePair(outputDir, dataDir, { ...proof, source: 'lib/agent-cassette-store.ts' });
    }
}

function runAmbulatoryPr943CodeMutant(outputDir, dataDir) {
    const scratch = path.join(outputDir, 'code-mutant-pr943');
    const secDir = path.join(scratch, 'lib', 'security');
    fs.mkdirSync(secDir, { recursive: true });
    for (const rel of ['lib', 'packages', 'scripts']) {
        fs.cpSync(path.join(ROOT, rel), path.join(scratch, rel), { recursive: true });
    }
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(scratch, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    const servicePath = path.join(secDir, 'ambulatory-destructive-service.ts');
    const original = fs.readFileSync(servicePath, 'utf8');
    const target = 'if (controlIsIdle(flow.controlId)) flows.delete(reference);';
    if (!original.includes(target)) {
        throw new Error('PR #943 code mutant anchor drifted in lib/security/ambulatory-destructive-service.ts');
    }
    const mutated = original.replace(
        target,
        "if (flow.webId !== null && resolve(flow.webId, flow.controlId).status === 'active') continue; flows.delete(reference);",
    );
    fs.writeFileSync(servicePath, mutated);
    const testFile = path.join(secDir, 'ambulatory-destructive-capacity.test.ts');
    const mutantData = path.join(dataDir, 'pr943-mutant');
    fs.mkdirSync(mutantData, { recursive: true });
    runCommand(
        outputDir,
        'ambulatory-flow-code-mutant-pr943',
        process.execPath,
        ['scripts/run-strip-types.mjs', '--test', '--test-reporter=tap', testFile],
        (status, log) => status === 1 && log.includes('ERR_ASSERTION'),
        { MEDIFLOW_DATA_DIR: mutantData },
    );
}

function verifyFirstVisitRecipient(jar, outputDir, dataDir) {
    const modelDir = path.join(ROOT, 'docs/formal/first-visit-recipient');
    verifyCoverageHashes(ROOT, 'docs/formal/first-visit-recipient/coverage.json');
    const config = fs.readFileSync(path.join(modelDir, 'MC.cfg'), 'utf8');
    const model = { modelDir, tlaFile: 'FirstVisitRecipient.tla' };
    runTlc(jar, outputDir, 'first-recipient-current', { ...model, configText: config });
    for (const [flag, rule] of [['CheckRecipient', 'FirstRecipient'], ['CheckGeneration', 'OriginalArchive']]) {
        runTlc(jar, outputDir, 'first-recipient-mutant-' + flag, {
            ...model, configText: config.replace(flag + ' = TRUE', flag + ' = FALSE'), expectViolation: rule,
        });
    }
    for (const witness of ['NoValidCommitWitness', 'NoVersionConflictWitness', 'NoReplacementConflictWitness']) {
        runTlc(jar, outputDir, 'first-recipient-reach-' + witness, {
            ...model, configText: config.replace(/^INVARIANTS .*$/m, 'INVARIANT ' + witness), expectViolation: witness,
        });
    }
    const file = 'lib/agent-incoming.test.ts';
    const title = 'first visit recipient follows the reviewed chart across selection and archive changes';
    const runner = 'scripts/run-strip-types.mjs';
    const args = ['--test', '--test-reporter=tap', '--test-name-pattern', title];
    const env = { MEDIFLOW_DATA_DIR: dataDir };
    runCommand(outputDir, 'first-recipient-code-current', process.execPath, [runner, ...args, file],
        (status, log) => status === 0 && log.includes(' - ' + title) && /^# pass 1$/m.test(log) && /^# fail 0$/m.test(log), env);
    withCodeCopy(outputDir, 'first-recipient', scratch => {
        const source = path.join(scratch, 'lib/agent-incoming.ts');
        const original = fs.readFileSync(source, 'utf8');
        const comparison = 'plan.patientId !== existing.patient.id || ';
        if (original.split(comparison).length !== 2) throw new Error('Review the first recipient comparison before updating its mutant');
        fs.writeFileSync(source, original.replace(comparison, ''));
        runCommand(outputDir, 'first-recipient-code-mutant', process.execPath, [path.join(scratch, runner), ...args, path.join(scratch, file)],
            (status, log) => status === 1 && log.includes('ERR_ASSERTION') && log.includes('a different first recipient must never be presented'), env);
    });
}

function withCodeCopy(outputDir, name, verify) {
    const scratch = fs.mkdtempSync(path.join(outputDir, name + '-code-'));
    try {
        for (const entry of [
            'lib', 'packages', 'scripts', 'components', 'native/contracts',
            'native/MediFlowMac/Sources/MediFlowAppleShared/Resources/confirmation-pin.json',
        ]) {
            fs.cpSync(path.join(ROOT, entry), path.join(scratch, entry), { recursive: true });
        }
        fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(scratch, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
        verify(scratch);
    } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
    }
}

function checkModel(jar, outputDir, name, module, mutants, witnesses, { coveragePath = `${name}/coverage.json`, progress } = {}) {
    const modelDir = path.join(ROOT, 'docs/formal', name);
    verifyCoverageHashes(ROOT, `docs/formal/${coveragePath}`);
    const config = fs.readFileSync(path.join(modelDir, 'MC.cfg'), 'utf8');
    const model = { modelDir, tlaFile: module + '.tla' };
    runTlc(jar, outputDir, name + '-current', { ...model, configText: config });
    for (const [setting, replacement, rule] of mutants) {
        if (config.split(setting).length !== 2) throw new Error('Review model mutant setting: ' + setting);
        runTlc(jar, outputDir, name + '-mutant-' + rule, {
            ...model, configText: config.replace(setting, replacement), expectViolation: rule,
        });
    }
    if (progress) {
        const properties = config.match(/^PROPERTIES (.+)$/m)?.[1].trim().split(/\s+/) ?? [];
        if (!properties.length || properties.toSorted().join(' ') !== Object.keys(progress).sort().join(' ')
            || !/^CHECK_DEADLOCK TRUE$/m.test(config) || !/^SPECIFICATION Spec$/m.test(config)) {
            throw new Error(name + ': enable deadlock checking and map each progress property to its antecedent witness');
        }
        for (const property of properties) {
            const unfair = config.replace(/^SPECIFICATION Spec$/m, 'INIT Init\nNEXT Next')
                .replace(/^PROPERTIES .+$/m, 'PROPERTY ' + property);
            runTlc(jar, outputDir, name + '-unfair-' + property, { ...model, configText: unfair, expectViolation: 'stuttering' });
        }
    }
    for (const witness of [...witnesses, ...Object.values(progress ?? {})]) {
        runTlc(jar, outputDir, name + '-reach-' + witness, {
            ...model, configText: config.replace(/^INVARIANTS? .*$/m, 'INVARIANT ' + witness), expectViolation: witness,
        });
    }
}

function verifyDurableCommands(jar, outputDir, dataDir) {
    checkModel(jar, outputDir, 'durable-therapy-command', 'DurableTherapyCommand', [
        ['ReplayOnce = TRUE', 'ReplayOnce = FALSE', 'SingleEffect'],
        ['CheckBinding = TRUE', 'CheckBinding = FALSE', 'DistinctBinding'],
        ['CheckHistory = TRUE', 'CheckHistory = FALSE', 'TruthfulRead'],
    ], ['NoCompleted', 'NoLostCommit', 'NoCloseAfterLostCommit', 'NoPreSendFailure', 'NoReplay', 'NoCollision', 'NoClosedRead', 'NoHistoricalRead']);
    const runner = 'scripts/run-strip-types.mjs';
    const writer = 'lib/therapy-status-durable-model.test.ts';
    const writerTitle = 'durable therapy command survives a lost reply and archive reopen';
    const env = { MEDIFLOW_DATA_DIR: dataDir };
    function checkTest(label, file, title) {
        runCommand(outputDir, label, process.execPath, [runner, '--test', '--test-reporter=tap', '--test-name-pattern', title, file],
            (status, log) => status === 0 && log.includes(title) && /^# pass 1$/m.test(log) && /^# fail 0$/m.test(log), env);
    }
    checkTest('durable-therapy-code-current', writer, writerTitle);
    withCodeCopy(outputDir, 'durable-therapy', scratch => {
        const source = path.join(scratch, 'lib/therapy-status-command-service.ts');
        const original = fs.readFileSync(source, 'utf8');
        const comparison = "|| (target !== undefined && row.outcome !== 'closed' && row.target !== target)";
        if (original.split(comparison).length !== 2) throw new Error('Review the durable command target binding');
        fs.writeFileSync(source, original.replace(comparison, ''));
        runCommand(outputDir, 'durable-therapy-code-mutant', process.execPath, [
            path.join(scratch, runner), '--test', '--test-reporter=tap', path.join(scratch, writer),
        ], (status, log) => status === 1 && log.includes('a reused identifier must reject a different target') && log.includes('ERR_ASSERTION') && /^# fail 1$/m.test(log), env);
    });
    const controller = 'lib/therapy-status-command-confirmation.test.ts';
    checkTest('durable-therapy-display-current', controller, 'an imported applied receipt is shown as history');
    checkTest('durable-therapy-presend-current', controller, 'storage unavailable denies before transport');
    checkTest('durable-therapy-unknown-current', controller, 'unknown does not retry on reread/reload');

    checkModel(jar, outputDir, 'patient-import-reconciliation', 'PatientImportReconciliation',
        [['RetryAbsent = FALSE', 'RetryAbsent = TRUE', 'NoSecondSend']], ['NoLateCommitWitness']);
    checkTest('patient-import-code-current', 'lib/patient-bulk-import-session.test.ts', 'absent import row can commit late');

    checkModel(jar, outputDir, 'local-operation', 'LocalOperation', [
        ['UnsafePreparation = FALSE', 'UnsafePreparation = TRUE', 'NoUnreconciledPreparation'],
        ['UnsafeDispatch = FALSE', 'UnsafeDispatch = TRUE', 'NoDispatchBeforeMarker'],
    ], ['NoAutomaticWitness'], { coveragePath: 'local-operation/reconciliation-coverage.json' });
    checkTest('local-operation-marker-code-current', 'lib/local-operation/review-regressions.test.ts', 'dispatch unico vincolato a marker');
    checkTest('local-operation-reconcile-code-current', 'lib/local-operation/service.test.ts', 'risposta persa, riavvio, riconciliazione senza duplicato');
}

function checkRuntimePair(outputDir, dataDir, { name, file, title, source, anchor, replacement, assertion }) {
    const runner = 'scripts/run-strip-types.mjs';
    const args = ['--test', '--test-reporter=tap', '--test-name-pattern', title];
    const env = { MEDIFLOW_DATA_DIR: dataDir };
    runCommand(outputDir, name + '-code-current', process.execPath, [runner, ...args, file],
        (status, log) => status === 0 && log.includes(title) && /^# pass 1$/m.test(log) && /^# fail 0$/m.test(log), env);
    withCodeCopy(outputDir, name, scratch => {
        const target = path.join(scratch, source);
        const original = fs.readFileSync(target, 'utf8');
        if (original.split(anchor).length !== 2) throw new Error('Review the runtime mutation in ' + source);
        fs.writeFileSync(target, original.replace(anchor, replacement));
        runCommand(outputDir, name + '-code-mutant', process.execPath, [path.join(scratch, runner), ...args, path.join(scratch, file)],
            (status, log) => status === 1 && log.includes(assertion) && log.includes('ERR_ASSERTION') && /^# fail 1$/m.test(log), env);
    });
}

function verifyCredentialGeneration(jar, outputDir, dataDir) {
    const name = 'credential-generation';
    checkModel(jar, outputDir, name, 'CredentialGeneration', [
        ['WholeBundle = TRUE', 'WholeBundle = FALSE', 'OneGeneration'],
        ['PreserveKey = TRUE', 'PreserveKey = FALSE', 'OpensCorpus'],
        ['CheckCurrent = TRUE', 'CheckCurrent = FALSE', 'OneWinner'],
    ], ['NoChange', 'NoRecovery', 'NoOldRead', 'NoLostCommit', 'NoConflict']);
    checkRuntimePair(outputDir, dataDir, {
        name, file: 'lib/security/pin-change-service.test.ts', title: 'both credential paths open the original corpus',
        source: 'lib/security/pin-change-service.ts',
        anchor: "eq(users.id, account.id),\n                mode === 'recovery'",
        replacement: "eq(users.id, ''),\n                mode === 'recovery'",
        assertion: 'a complete replacement kit must commit',
    });
    const file = 'lib/security/pin-change-service.test.ts';
    const pattern = 'a concurrent credential change or an unavailable retirement|two recoveries at once, or one interrupted inside its write';
    runCommand(outputDir, name + '-code-contention', process.execPath,
        ['scripts/run-strip-types.mjs', '--test', '--test-reporter=tap', '--test-name-pattern', pattern, file],
        (status, log) => status === 0 && /^# pass 2$/m.test(log) && /^# fail 0$/m.test(log), { MEDIFLOW_DATA_DIR: dataDir });
}

function verifyDocumentCreateTuple(jar, outputDir, dataDir) {
    const name = 'document-create-tuple';
    checkModel(jar, outputDir, name, 'DocumentCreateTuple', [
        ['AtomicPublish = TRUE', 'AtomicPublish = FALSE', 'CompleteTuple'],
        ['ReplayOnly = TRUE', 'ReplayOnly = FALSE', 'AtMostOnce'],
        ['CheckReview = TRUE', 'CheckReview = FALSE', 'ReviewedSource'],
    ], ['NoSuccessfulTuple', 'NoReplayAfterLoss', 'NoRetiredRead', 'NoInterruptedRead', 'NoStaleRetirement']);
    checkRuntimePair(outputDir, dataDir, {
        name, file: 'lib/patient-document-create-process.test.ts', title: 'document creation tuple survives reopen',
        source: 'lib/patient-document-create-command.ts',
        anchor: "if (known.outcome !== 'unknown') return known;\n            const preview = approvals.consume",
        replacement: "if (known.outcome !== 'unknown') return { outcome: 'unknown' as const };\n            const preview = approvals.consume",
        assertion: 'replay must return the committed document receipt',
    });
    const pattern = 'positive reviewed command then source-changed cannot create|another instance can retire an in-flight command';
    runCommand(outputDir, name + '-code-review', process.execPath,
        ['scripts/run-strip-types.mjs', '--test', '--test-reporter=tap', '--test-name-pattern', pattern, 'lib/patient-document-create-command.test.ts'],
        (status, log) => status === 0 && /^# pass 2$/m.test(log) && /^# fail 0$/m.test(log), { MEDIFLOW_DATA_DIR: dataDir });
}

function verifyArchiveLifecycle(jar, outputDir, dataDir) {
    checkModel(jar, outputDir, 'archive-maintenance', 'ArchiveMaintenance', [
        ['Drain = TRUE', 'Drain = FALSE', 'Exclusive'],
        ['Fence = TRUE', 'Fence = FALSE', 'BoundWrite'],
        ['RequireAbsent = TRUE', 'RequireAbsent = FALSE', 'ProtectedLease'],
    ], ['NoDraining', 'NoReplacement', 'NoStaleDenial', 'NoSwapAfterRetirement']);
    checkRuntimePair(outputDir, dataDir, {
        name: 'archive-lease-retirement', file: 'lib/sqlite-maintenance-admission.test.ts',
        title: 'an inconclusive PID probe preserves the lease and refuses maintenance',
        source: 'lib/sqlite-maintenance-admission.mjs', anchor: "if (state === 'absent')", replacement: "if (state !== 'present')",
        assertion: 'uncertain owner must block maintenance',
    });
    checkRuntimePair(outputDir, dataDir, {
        name: 'archive-maintenance', file: 'lib/sqlite-maintenance-admission.test.ts',
        title: 'physical replacement drains both participants and rejects the old generation at commit',
        source: 'lib/archive-generation.ts', anchor: 'if (expected !== current)', replacement: 'if (current)',
        assertion: 'the replacement admits its current generation',
    });
    checkModel(jar, outputDir, 'archive-swap-recovery', 'ArchiveSwapRecovery', [
        ['FollowMarker = TRUE', 'FollowMarker = FALSE', 'MarkerChoice'],
        ['KeepSnapshot = TRUE', 'KeepSnapshot = FALSE', 'OriginalAvailable'],
        ['KeepLive = TRUE', 'KeepLive = FALSE', 'Survivor'],
        ['CheckOwner = TRUE', 'CheckOwner = FALSE', 'OwnerTerminated'],
        ['RecognizeRetiredIntent = TRUE', 'RecognizeRetiredIntent = FALSE', 'deadlock'],
    ], ['NoRollback', 'NoRollForward', 'NoPartialCleanup', 'NoRetiredIntent', 'NoIntentWithoutJournal', 'NoRetiredCleanOpen'], {
        progress: { RecoverableRestartSelects: 'NoRecoverableRestart', AmbiguousRestartHolds: 'NoAmbiguousRestart', CleanRestartOpens: 'NoRetiredCleanRestart' },
    });
    const cleanRestart = 'a clean restart reopens the recovered archive with only retired intent evidence';
    runCommand(outputDir, 'archive-swap-clean-restart', process.execPath,
        ['scripts/run-strip-types.mjs', '--test', '--test-reporter=tap', '--test-name-pattern', cleanRestart, 'lib/sqlite-swap-startup.test.ts'],
        (status, log) => status === 0 && log.includes(' - ' + cleanRestart) && /^# pass 1$/m.test(log) && /^# fail 0$/m.test(log),
        { MEDIFLOW_DATA_DIR: dataDir });
    checkRuntimePair(outputDir, dataDir, {
        name: 'archive-swap-recovery', file: 'lib/sqlite-swap-recovery.test.ts',
        title: 'recovery selects a decryptable corpus with the expected digest for every table',
        source: 'lib/sqlite-repair.ts', anchor: "return { status: 'RECOVERED', complete: () => {",
        replacement: "if (context.journal) return { status: 'HOLD' }; return { status: 'RECOVERED', complete: () => {",
        assertion: 'an unambiguous journal must select a corpus',
    });
    checkRuntimePair(outputDir, dataDir, {
        name: 'archive-swap-intent', file: 'lib/sqlite-swap-startup.test.ts',
        title: 'openDbServer keeps every artifact on hold with intent-of-another-owner',
        source: 'lib/sqlite-maintenance-admission.mjs', anchor: "record.role === 'maintenance' ? record.pid !== owner",
        replacement: "record.role === 'maintenance' ? false",
        assertion: 'intent-of-another-owner must stay on hold',
    });
    checkModel(jar, outputDir, 'manual-web-lock', 'ManualWebLock', [
        ['ConfirmRetirement = TRUE', 'ConfirmRetirement = FALSE', 'RetiredBeforeConfirmation'],
        ['CheckCurrent = TRUE', 'CheckCurrent = FALSE', 'NoLateWrite'],
    ], ['NoValidWrite', 'NoWebDenial', 'NoAgentDenial', 'NoRevocationFailure'], {
        progress: { LockReturnsReceipt: 'NoPendingRetirement', RetiredIsConfirmed: 'NoRetiredPendingReceipt' },
    });
    checkRuntimePair(outputDir, dataDir, {
        name: 'manual-web-lock', file: 'lib/security/agent-mandate-lock.test.ts',
        title: 'manual lock confirms retirement before pending Web and agent writes can resume',
        source: 'lib/security/web-auth-application-lock-server.ts',
        anchor: 'createApplicationLockResponse(confirmedReceipt)', replacement: 'createApplicationLockResponse(unconfirmedReceipt)',
        assertion: 'completed manual retirement must be visible',
    });
    for (const [name, title, file] of [
        ['revocation-failure', 'failed mandate audit retires the Web session and cannot confirm the lock on retry', 'lib/security/agent-mandate-lock.test.ts'],
        ['pending-http', 'lock while HTTP body pending denies late execute with actual owner retirement', 'lib/therapy-status-command-http.test.ts'],
    ]) {
        runCommand(outputDir, 'manual-web-lock-code-' + name, process.execPath,
            ['scripts/run-strip-types.mjs', '--test', '--test-reporter=tap', '--test-name-pattern', title, file],
            (status, log) => status === 0 && log.includes(title) && /^# pass 1$/m.test(log) && /^# fail 0$/m.test(log),
            { MEDIFLOW_DATA_DIR: dataDir });
    }
}

function verifyItemDecision(jar, outputDir, dataDir) {
    const name = 'agent-item-decision';
    checkModel(jar, outputDir, name, 'ItemDecision', [
        ['CheckPending = TRUE', 'CheckPending = FALSE', 'OnceWritten'],
        ['CheckAdmission = TRUE', 'CheckAdmission = FALSE', 'DeniedChangesNothing'],
        ['CheckRecipient = TRUE', 'CheckRecipient = FALSE', 'OneRecipient'],
        ['CheckComplete = TRUE', 'CheckComplete = FALSE', 'AppliedMeansAllKept'],
    ], ['ReachPartial']);
    checkRuntimePair(outputDir, dataDir, {
        name, file: 'lib/agent-visit-item-decision.test.ts', title: 'the proposals of one visit never reach a second chart',
        source: 'lib/agent-visit-application.ts',
        anchor: "        } else {\n            if (visitRecipients(cassette.id).some(recipient => recipient !== input.patientId)) throw new AgentApplicationDenied(409);",
        replacement: '        } else {',
        assertion: 'a kept proposal must never reach a second chart',
    });
}

function passedSuiteWith(title) {
    return (status, log) => status === 0 && /^# fail 0$/m.test(log) && /^# skipped 0$/m.test(log)
        && log.split('\n').some(line => /^ok \d+ - /.test(line) && line.endsWith(' - ' + title));
}

async function main() {
    const jar = await resolveTlaJar();
    const outputDir = externalDirectory(process.env.MEDIFLOW_FORMAL_OUTPUT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-formal-models-')));
    const dataDir = path.join(outputDir, 'synthetic-data');
    fs.mkdirSync(dataDir, { recursive: true });
    console.log(`Formal verification artifacts: ${outputDir}`);

    const flowDir = path.join(ROOT, 'docs/formal/ambulatory-destructive-flow');
    verifyCoverageHashes(ROOT, 'docs/formal/ambulatory-destructive-flow/coverage.json');
    const flowCfg = fs.readFileSync(path.join(flowDir, 'MC.cfg'), 'utf8');
    runTlc(jar, outputDir, 'ambulatory-flow-current', { modelDir: flowDir, tlaFile: 'AmbulatoryDestructiveFlow.tla', configText: flowCfg });
    runTlc(jar, outputDir, 'ambulatory-flow-mutant-pr943-webid', {
        modelDir: flowDir,
        tlaFile: 'AmbulatoryDestructiveFlow.tla',
        configText: flowCfg
            .replace('CheckFlowWebIdOnly = FALSE', 'CheckFlowWebIdOnly = TRUE')
            .replace(/INVARIANTS[\s\S]*/, 'INVARIANT NoOrphanedActiveSession\n'),
        expectViolation: 'NoOrphanedActiveSession',
    });
    runTlc(jar, outputDir, 'ambulatory-flow-mutant-pr943-skiplock', {
        modelDir: flowDir,
        tlaFile: 'AmbulatoryDestructiveFlow.tla',
        configText: flowCfg
            .replace('SkipControlLockOnPrune = FALSE', 'SkipControlLockOnPrune = TRUE')
            .replace(/INVARIANTS[\s\S]*/, 'INVARIANT NoSessionBornAfterPrune\n'),
        expectViolation: 'NoSessionBornAfterPrune',
    });
    for (const witness of ['NoActiveRetireWitness', 'NoPruneAfterPendingLoginWitness']) {
        runTlc(jar, outputDir, `ambulatory-flow-reach-${witness}`, {
            modelDir: flowDir,
            tlaFile: 'AmbulatoryDestructiveFlow.tla',
            configText: flowCfg.replace(/INVARIANTS[\s\S]*/, `INVARIANT ${witness}\n`),
            expectViolation: witness,
        });
    }
    const flowData = path.join(dataDir, 'flow');
    fs.mkdirSync(flowData, { recursive: true });
    runCommand(
        outputDir,
        'ambulatory-flow-code-current',
        process.execPath,
        ['scripts/run-strip-types.mjs', '--test', '--test-reporter=tap', 'lib/security/ambulatory-destructive-capacity.test.ts'],
        passedSuiteWith('un login ancora in corso sul controllo di un flow potato non può più aprire una sessione admin'),
        { MEDIFLOW_DATA_DIR: flowData },
    );
    runAmbulatoryPr943CodeMutant(outputDir, dataDir);

    verifyCassetteModels(jar, outputDir, dataDir);

    const unlockDir = path.join(ROOT, 'docs/formal/agent-unlock');
    const unlockCfg = fs.readFileSync(path.join(unlockDir, 'MC.cfg'), 'utf8');
    runTlc(jar, outputDir, 'agent-unlock-current', { modelDir: unlockDir, tlaFile: 'AgentUnlock.tla', configText: unlockCfg, deadlock: false });
    runTlc(jar, outputDir, 'agent-unlock-mutant-ignore-manual-lock', {
        modelDir: unlockDir,
        tlaFile: 'AgentUnlock.tla',
        configText: unlockCfg.replace('IgnoreManualLock = FALSE', 'IgnoreManualLock = TRUE'),
        deadlock: false,
        expectViolation: 'NoUnauthorizedDeposit',
    });
    runTlc(jar, outputDir, 'agent-unlock-reach-NoSharedWitness', {
        modelDir: unlockDir,
        tlaFile: 'AgentUnlock.tla',
        configText: unlockCfg.replace(/INVARIANTS[\s\S]*/, 'INVARIANT NoSharedWitness\n'),
        deadlock: false,
        expectViolation: 'NoSharedWitness',
    });
    runTlc(jar, outputDir, 'agent-unlock-reach-NoIdleDepositWitness', {
        modelDir: unlockDir,
        tlaFile: 'AgentUnlock.tla',
        configText: unlockCfg.replace(/INVARIANTS[\s\S]*/, 'INVARIANT NoIdleDepositWitness\n'),
        deadlock: false,
        expectViolation: 'NoIdleDepositWitness',
    });
    const unlockData = path.join(dataDir, 'unlock');
    fs.mkdirSync(unlockData, { recursive: true });
    runCommand(
        outputDir,
        'agent-unlock-code-current',
        process.execPath,
        ['scripts/run-strip-types.mjs', '--test', '--test-reporter=tap', 'lib/agent-registration-store.test.ts'],
        passedSuiteWith('only a registered agent retrieves current unlock authority, once per unlock, with original policy and provenance'),
        { MEDIFLOW_DATA_DIR: unlockData },
    );

    const confirmDir = path.join(ROOT, 'docs/formal/agent-visit-confirmation');
    const confirmCfg = fs.readFileSync(path.join(confirmDir, 'MC.cfg'), 'utf8');
    runTlc(jar, outputDir, 'visit-confirmation-current', { modelDir: confirmDir, tlaFile: 'VisitConfirmation.tla', configText: confirmCfg });
    runTlc(jar, outputDir, 'visit-confirmation-mutant-binding', {
        modelDir: confirmDir,
        tlaFile: 'VisitConfirmation.tla',
        configText: confirmCfg.replace('CheckBinding = TRUE', 'CheckBinding = FALSE'),
        expectViolation: 'BoundCommit',
    });
    runTlc(jar, outputDir, 'visit-confirmation-mutant-consumption', {
        modelDir: confirmDir,
        tlaFile: 'VisitConfirmation.tla',
        configText: confirmCfg.replace('CheckConsumption = TRUE', 'CheckConsumption = FALSE'),
        expectViolation: 'OnceAndAtomic',
    });
    runTlc(jar, outputDir, 'visit-confirmation-reach-Reachable', {
        modelDir: confirmDir,
        tlaFile: 'VisitConfirmation.tla',
        configText: confirmCfg.replace(/INVARIANTS[\s\S]*/, 'INVARIANT Reachable\nCHECK_DEADLOCK FALSE\n'),
        expectViolation: 'Reachable',
    });
    const confirmData = path.join(dataDir, 'confirm');
    fs.mkdirSync(confirmData, { recursive: true });
    runCommand(
        outputDir,
        'visit-confirmation-code-current',
        process.execPath,
        ['scripts/run-strip-types.mjs', '--test', '--test-reporter=tap', 'lib/agent-visit-application.test.ts'],
        passedSuiteWith('native approval commits and audits exactly one plan, and a valid proof cannot be reused or moved'),
        { MEDIFLOW_DATA_DIR: confirmData },
    );

    checkModel(jar, outputDir, 'desktop-chat-release', 'DesktopChatRelease', [
        ['CheckPreparation = TRUE', 'CheckPreparation = FALSE', 'PreparedWhileActive'],
        ['CheckConsumption = TRUE', 'CheckConsumption = FALSE', 'SingleDelivery'],
        ['CheckPatient = TRUE', 'CheckPatient = FALSE', 'OriginalPatient'],
        ['CheckArchive = TRUE', 'CheckArchive = FALSE', 'OriginalArchive'],
        ['CheckReturnRevision = TRUE', 'CheckReturnRevision = FALSE', 'CurrentRevision'],
        ['CheckRecipient = TRUE', 'CheckRecipient = FALSE', 'SameRecipient'],
        ['CheckDraftRevision = TRUE', 'CheckDraftRevision = FALSE', 'CurrentDraft'],
    ], ['NoTwoRecipientsWitness', 'NoRefinedFinishWitness']);
    verifyArchiveLifecycle(jar, outputDir, dataDir);
    verifyFirstVisitRecipient(jar, outputDir, dataDir);
    checkModel(jar, outputDir, 'therapy-status/paired-create', 'PairedTherapyCreate', [
        ['ConfirmReplay = TRUE', 'ConfirmReplay = FALSE', 'ExactRetryConfirmed'],
        ['CheckBinding = TRUE', 'CheckBinding = FALSE', 'ReceiptBound'],
        ['AuditReplay = FALSE', 'AuditReplay = TRUE', 'SingleCreationAudit'],
    ], ['NoLostCreateReplayed', 'NoChangedVersionConflict'], { coveragePath: 'therapy-status/coverage.json' });
    verifyDurableCommands(jar, outputDir, dataDir);
    verifyCredentialGeneration(jar, outputDir, dataDir);
    verifyDocumentCreateTuple(jar, outputDir, dataDir);
    verifyItemDecision(jar, outputDir, dataDir);

    console.log('All formal models, bug-replay mutants, witnesses, and runtime proofs passed.');
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
