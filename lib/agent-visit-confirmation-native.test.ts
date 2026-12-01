import assert from 'node:assert/strict';
import childProcess, { type ChildProcess } from 'node:child_process';
import { createPrivateKey, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { agentApplicationSchema } from './agent-visit-application-contract';
import { confirmationDigest, createVisitConfirmationChallenge, verifyVisitConfirmationProof } from './agent-visit-confirmation-proof';
import { sealVisitConfirmationPresentation } from './agent-visit-confirmation-browser';
import vector from '../native/AgentVisitConfirmation/protocol-vector.synthetic.json' with { type: 'json' };

const planFromVector = agentApplicationSchema.parse(vector.plan);
const signedBytes = Buffer.from(vector.frame.challenge, 'base64').toString('utf8');
const signingKey = createPrivateKey({ key: { ...vector.signingJwk, kty: 'EC', crv: 'P-256' }, format: 'jwk' });
const identifier = 'com.mediflow.agent-visit-confirmation';

test('TypeScript verifies the fixed Swift signature over the exact encrypted presentation and plan', () => {
    const challenge = createVisitConfirmationChallenge(vector.binding, planFromVector, vector.frame.presentation, vector.registration.signingPublicKey);
    const challengeBody = JSON.parse(signedBytes);
    const { nonce, ...generated } = JSON.parse(challenge.bytes);
    assert.equal(Buffer.from(nonce, 'base64').length, 32);
    const { nonce: recordedNonce, ...expected } = challengeBody;
    assert.equal(Buffer.from(recordedNonce, 'base64').length, 32);
    assert.deepEqual(generated, expected);
    const recorded = { ...challenge, bytes: signedBytes };
    assert.equal(verifyVisitConfirmationProof(recorded, vector.proof, planFromVector, vector.now), 'account-password');
    const freshSwiftProof = process.env.MEDIFLOW_TEST_SWIFT_VISIT_PROOF;
    if (freshSwiftProof) {
        assert.equal(verifyVisitConfirmationProof(recorded, JSON.parse(readFileSync(freshSwiftProof, 'utf8')), planFromVector, vector.now), 'account-password');
    }
    assert.equal(verifyVisitConfirmationProof({ ...recorded, bytes: signedBytes + ' ' }, vector.proof, planFromVector, vector.now), null);
});

async function syntheticPeer(t: TestContext) {
    const directory = mkdtempSync(join(tmpdir(), 'mediflow-test-visit-panel-'));
    const executable = join(realpathSync(directory), 'panel');
    const script = `#!${process.execPath}
const { createInterface } = require('node:readline');
const { createPrivateKey, sign } = require('node:crypto');
const key = createPrivateKey(${JSON.stringify(signingKey.export({ type: 'pkcs8', format: 'pem' }))});
console.log(${JSON.stringify(JSON.stringify(vector.registration))});
const lines = createInterface({ input: process.stdin });
lines.once('line', line => {
    const { challenge } = JSON.parse(line);
    const policy = 'account-password';
    const message = Buffer.from(challenge, 'base64').toString('utf8') + '\\n' + policy;
    const signature = sign('sha256', Buffer.from(message), { key, dsaEncoding: 'ieee-p1363' }).toString('base64');
    console.log(JSON.stringify({ policy, signature }));
});
`;
    writeFileSync(executable, script, { mode: 0o700 });
    const expectedCdhash = 'a'.repeat(40);
    const execEnvironment = {
        MEDIFLOW_VISIT_CONFIRMATION_HELPER: executable,
        MEDIFLOW_VISIT_CONFIRMATION_HELPER_SHA256: confirmationDigest(script),
        MEDIFLOW_VISIT_CONFIRMATION_HELPER_CDHASH: expectedCdhash,
    };
    const previous = Object.entries(execEnvironment).map(([name]) => [name, process.env[name]] as const);
    Object.assign(process.env, execEnvironment);
    let liveCdhash = 'b'.repeat(40);

    let child: ChildProcess | undefined;
    let closed: Promise<unknown> | undefined;
    const spawn = childProcess.spawn;
    t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof spawn>) => {
        child = spawn(...args);
        closed = once(child, 'close');
        return child;
    });
    const calls: string[][] = [];
    const originalExecFile = childProcess.execFile;
    const execFile = () => assert.fail('expected promisified codesign');
    Object.defineProperty(execFile, promisify.custom, { value: async (command: string, args: string[]) => {
        assert.equal(command, '/usr/bin/codesign');
        calls.push(args);
        return { stdout: '', stderr: args[0] === '--display'
            ? `Identifier=${identifier}\nCDHash=${liveCdhash}\nCodeDirectory v=20500 flags=0x10000(runtime)\n`
            : '' };
    } });
    childProcess.execFile = execFile as unknown as typeof childProcess.execFile;
    syncBuiltinESMExports();
    t.after(async () => {
        if (child?.exitCode === null && child.signalCode === null) child.kill();
        await closed;
        t.mock.restoreAll();
        childProcess.execFile = originalExecFile;
        for (const [name, value] of previous) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        syncBuiltinESMExports();
        rmSync(directory, { recursive: true, force: true });
    });
    const { launchNativeVisitConfirmation } = await import('./agent-visit-confirmation-native');
    const deadline = AbortSignal.timeout(10_000);
    return {
        launch: () => {
            calls.length = 0;
            return launchNativeVisitConfirmation(deadline);
        },
        useExpectedCdhash() { liveCdhash = expectedCdhash; },
        async waitForExit() { assert.ok(closed); await closed; },
        assertSignatureChecks(times: number) {
            assert.ok(child?.pid);
            const target = '+' + child.pid;
            assert.equal(calls.length, 1 + times * 2);
            assert.deepEqual(calls[0], ['--verify', '--strict',
                `-R=anchor apple generic and identifier "${identifier}" and cdhash H"${expectedCdhash}" and !(entitlement["com.apple.security.get-task-allow"] exists)`,
                executable]);
            for (let i = 0; i < times; i++) {
                assert.deepEqual(calls[1 + i * 2], ['--verify', '--strict', target]);
                assert.deepEqual(calls[2 + i * 2], ['--display', '--verbose=4', target]);
            }
        },
    };
}

test('the native launcher and visit writer require a pinned, live peer', { skip: process.platform !== 'darwin' }, async t => {
    const peer = await syntheticPeer(t);
    await t.test('rejects a different running CDHash before accepting registration', async () => {
        await assert.rejects(async () => {
            const panel = await peer.launch();
            panel.stop();
        }, /VISIT_CONFIRMATION_NATIVE_DENIED/u);
        peer.assertSignatureChecks(1);
        await peer.waitForExit();
    });

    await t.test('a panel that exits after signing cannot apply a visit or write a receipt', async () => {
        peer.useExpectedCdhash();
        const directory = mkdtempSync(join(tmpdir(), 'mediflow-test-visit-archive-'));
        process.env.MEDIFLOW_DATA_DIR = directory;
        process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
        const { dbServer, openDbServer } = await import('./db-server');
        const database = openDbServer();
        t.after(() => { dbServer.$client.close(); rmSync(directory, { recursive: true, force: true }); });
        const fixture = await import('./test-fixtures/clinical-writer-composition');
        fixture.seedComposition();
        const { createAgentMandateStore } = await import('./agent-mandate-store');
        const { createAgentPairingStore } = await import('./agent-pairing-store');
        const { createAgentCassetteStore } = await import('./agent-cassette-store');
        const { agentConfirmationPatientState, applyConfirmedAgentVisit, hasAgentVisitConfirmationReceipt } = await import('./agent-visit-application');
        const { archiveGenerationForSession } = await import('./security/archive-session-generation');
        const archiveGeneration = archiveGenerationForSession(fixture.session);
        assert.ok(archiveGeneration);
        const operations = ['visita.apri', 'visita.nota', 'visita.chiudi'] as const;
        const publicKey = vector.registration.agreementPublicKey;
        const mandate = createAgentMandateStore(database).create({
            id: randomUUID(), durationMs: 43_200_000, operations: [...operations], provider: 'local',
            allowsClinicalEgress: false, publicKey, wrappedPrivateKey: 'ENC:' + 'A'.repeat(16) + ':' + 'A'.repeat(64),
        }, fixture.session.userId, archiveGeneration);
        const pairings = createAgentPairingStore(database);
        const pairing = pairings.request('Synthetic native confirmation', [...operations]);
        pairings.approve(pairing.request.id, pairing.request.code, mandate.id, fixture.session.userId, archiveGeneration);
        const credential = pairings.poll(pairing.request.id, pairing.claim).credential;
        assert.ok(credential);
        const principal = database.transaction(() => pairings.principal(credential.token)).immediate();
        assert.ok(principal);
        const { visitId } = planFromVector;
        const [item] = planFromVector.items;
        const cassette = createAgentCassetteStore(database);
        const payload = new TextEncoder().encode(JSON.stringify({ text: 'synthetic native visit' }));
        const seal = (itemId: string, kind: 'anchor' | 'note') => sealAgentItemNode(publicKey,
            { mandateRef: mandate.id, visitId, itemId, kind }, payload);
        const revision = database.transaction(() => {
            const opened = cassette.open(principal, visitId, seal(visitId, 'anchor'));
            const added = cassette.add(principal, visitId, opened.revision, { id: item.id, kind: 'note', envelope: seal(item.id, 'note'),
                byteLength: payload.length, documentHash: null });
            return cassette.close(principal, visitId, added.revision).revision;
        }).immediate();
        const plan = agentApplicationSchema.parse({ ...planFromVector, patientId: fixture.patientId, cassetteRevision: revision });
        const reference = randomUUID();
        const panel = await peer.launch();
        const presentation = await sealVisitConfirmationPresentation(reference, panel.registration.agreementPublicKey, vector.presentation as Parameters<typeof sealVisitConfirmationPresentation>[2]);
        const challenge = createVisitConfirmationChallenge({
            ...vector.binding, ...principal, reference, sessionId: fixture.session.id, visitId, revision,
            patientId: plan.patientId, patientVersion: plan.expectedVersion,
            patientState: agentConfirmationPatientState(plan.patientId, plan.expectedVersion), expiresAt: Date.now() + 60_000,
        }, plan, presentation, panel.registration.signingPublicKey);
        const proof = await panel.confirm(challenge.bytes, presentation);
        assert.equal(verifyVisitConfirmationProof(challenge, proof, plan, Date.now()), 'account-password');
        peer.assertSignatureChecks(2);
        panel.assertLive();
        panel.complete();
        await peer.waitForExit();

        const before = fixture.compositionSnapshot();
        const request = new Request('http://127.0.0.1/api/agent-mandates/confirmation', { method: 'POST' });
        assert.throws(() => applyConfirmedAgentVisit(request, fixture.session, plan, { challenge, proof, assertLive: panel.assertLive }),
            /VISIT_CONFIRMATION_NATIVE_DENIED/u);
        assert.deepEqual(fixture.compositionSnapshot(), before);
        assert.equal(hasAgentVisitConfirmationReceipt(reference, principal), false);
    });
});
