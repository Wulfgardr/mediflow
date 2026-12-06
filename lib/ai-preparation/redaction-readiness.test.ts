import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { parseRedactionRuntimeIdentity } from '../ai-redaction-evidence.ts';
import { syntheticRedactionEvidence } from '../ai-redaction-evidence.test-support.ts';

const { readRedactionReadiness } = await import('./redaction-readiness.ts');

const root = mkdtempSync(path.join(os.tmpdir(), 'mediflow-redaction-readiness-'));
const previous = process.env.MEDIFLOW_DATA_DIR;
after(() => {
    if (previous === undefined) delete process.env.MEDIFLOW_DATA_DIR; else process.env.MEDIFLOW_DATA_DIR = previous;
    rmSync(root, { recursive: true, force: true });
});
let directories = 0;

function installedEvidence(mutate: (evidence: ReturnType<typeof syntheticRedactionEvidence>) => void = () => {}) {
    const data = path.join(root, `data-${++directories}`);
    process.env.MEDIFLOW_DATA_DIR = data;
    const lane = path.join(data, 'ai', 'rollout-readiness', 'redaction');
    mkdirSync(lane, { recursive: true });
    const corpusPath = path.join(data, 'corpus.json'), reportPath = path.join(data, 'report.json');
    const evidence = syntheticRedactionEvidence({ corpusPath });
    mutate(evidence);
    writeFileSync(corpusPath, JSON.stringify(evidence.corpus));
    writeFileSync(reportPath, JSON.stringify(evidence.validation));
    const write = (rollout: unknown) => writeFileSync(path.join(lane, 'latest.json'), JSON.stringify({ ...(rollout as object), reportPath }));
    write(evidence.rollout);
    const identity = parseRedactionRuntimeIdentity(evidence.observed)!;
    let clock = evidence.now;
    const installation = () => Object.freeze({ configuration: { pythonExecutable: '/synthetic/python', workerPath: '/synthetic/worker', modelDirectory: '/synthetic/model' },
        identity, descriptorSha256: 'd'.repeat(64) });
    return { identity, evidence, rewrite: () => write({ ...evidence.rollout, note: 'changed' }),
        sources: { installation, now: () => clock }, setClock: (value: number) => { clock = value; } };
}

test('prontezza reale: valida solo con lo stesso riconoscitore della preparazione', () => {
    const installed = installedEvidence();
    assert.equal(typeof readRedactionReadiness(installed.identity, installed.sources).evidenceDigest, 'string');
    assert.throws(() => readRedactionReadiness({ ...installed.identity, pythonSha256: 'b'.repeat(64) }, installed.sources), /redaction_observation_mismatch/u);
    assert.throws(() => readRedactionReadiness(null, installed.sources), /redaction_observation_mismatch/u);
});

test('prontezza reale: un’evidenza non valida o scaduta non vale', () => {
    const blocked = installedEvidence((evidence) => { (evidence.rollout.blockers as unknown[]).push({ id: 'hold' }); });
    assert.throws(() => readRedactionReadiness(blocked.identity, blocked.sources), /redaction_evidence_denied/u);
    const expired = installedEvidence();
    expired.setClock(expired.evidence.now + 31 * 86_400_000);
    assert.throws(() => readRedactionReadiness(expired.identity, expired.sources), /redaction_evidence_denied/u);
});

test('prontezza reale: l’evidenza che scade o cambia fra anteprima e invio ferma l’invio', () => {
    const expiring = installedEvidence();
    const readiness = readRedactionReadiness(expiring.identity, expiring.sources);
    readiness.assertUnchanged();
    expiring.setClock(readiness.expiresAt);
    assert.throws(() => readiness.assertUnchanged(), /readiness_changed/u);

    const changed = installedEvidence();
    const current = readRedactionReadiness(changed.identity, changed.sources);
    changed.rewrite();
    assert.throws(() => current.assertUnchanged(), /readiness_changed/u);
});
