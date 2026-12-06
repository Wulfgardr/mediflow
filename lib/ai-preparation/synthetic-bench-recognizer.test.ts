import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
    admitSyntheticBenchRecognizer, createSyntheticBenchRunner, isSyntheticBenchRecognizer, SYNTHETIC_BENCH_PORT, SYNTHETIC_BENCH_RECOGNIZER_ENV,
    syntheticBenchReadiness, syntheticBenchRecognizerAdmitted,
} from './synthetic-bench-recognizer.ts';

const root = mkdtempSync(path.join(os.tmpdir(), 'mediflow-synthetic-bench-'));
after(() => rmSync(root, { recursive: true, force: true }));
const marked = path.join(root, 'marcato');
mkdirSync(marked);
writeFileSync(path.join(marked, 'SYNTHETIC_ONLY'), 'Banco e2e sintetico\n');
const unmarked = path.join(root, 'non-marcato');
mkdirSync(unmarked);
const linked = path.join(root, 'collegato');
mkdirSync(linked);
symlinkSync(path.join(marked, 'SYNTHETIC_ONLY'), path.join(linked, 'SYNTHETIC_ONLY'));
const BENCH = { NODE_ENV: 'development', [SYNTHETIC_BENCH_RECOGNIZER_ENV]: '1', PORT: SYNTHETIC_BENCH_PORT, MEDIFLOW_DATA_DIR: marked };

test('il riconoscitore di prova esiste solo nel banco e2e sintetico', () => {
    assert.equal(syntheticBenchRecognizerAdmitted(BENCH), true);
    const outside = [
        { ...BENCH, NODE_ENV: 'production' },
        { ...BENCH, [SYNTHETIC_BENCH_RECOGNIZER_ENV]: undefined },
        { ...BENCH, [SYNTHETIC_BENCH_RECOGNIZER_ENV]: 'true' },
        { ...BENCH, PORT: '3000' },
        { ...BENCH, PORT: undefined },
        { ...BENCH, MEDIFLOW_DATA_DIR: unmarked },
        { ...BENCH, MEDIFLOW_DATA_DIR: linked },
        { ...BENCH, MEDIFLOW_DATA_DIR: 'relativa' },
        { ...BENCH, MEDIFLOW_DATA_DIR: undefined },
    ];
    for (const env of outside) {
        assert.equal(syntheticBenchRecognizerAdmitted(env), false, JSON.stringify(env));
        assert.equal(admitSyntheticBenchRecognizer(env), null);
    }
});

test('il riconoscitore di prova chiede NODE_ENV development in modo esplicito, in ogni combinazione con gli altri requisiti', () => {
    const nodeEnvs = [undefined, '', 'development', 'Development', 'production', 'Production', 'test', ' development'];
    const flags = [undefined, '1', 'true'];
    const ports = [undefined, SYNTHETIC_BENCH_PORT, '3000', ` ${SYNTHETIC_BENCH_PORT}`];
    const archives = [undefined, marked, unmarked, linked, 'relativa'];
    let admitted = 0;
    for (const NODE_ENV of nodeEnvs) for (const flag of flags) for (const PORT of ports) for (const MEDIFLOW_DATA_DIR of archives) {
        const env = { NODE_ENV, [SYNTHETIC_BENCH_RECOGNIZER_ENV]: flag, PORT, MEDIFLOW_DATA_DIR };
        const expected = NODE_ENV === 'development' && flag === '1' && PORT === SYNTHETIC_BENCH_PORT && MEDIFLOW_DATA_DIR === marked;
        assert.equal(syntheticBenchRecognizerAdmitted(env), expected, JSON.stringify(env));
        if (expected) admitted += 1;
    }
    assert.equal(admitted, 1);
});

test('il prodotto installato gira con NODE_ENV production e non raggiunge il riconoscitore di prova', () => {
    assert.equal(admitSyntheticBenchRecognizer({ ...BENCH, NODE_ENV: 'production' }), null);
    assert.equal(admitSyntheticBenchRecognizer({}), null);
    assert.equal(isSyntheticBenchRecognizer({ kind: 'synthetic_bench' }), false);
    assert.equal(isSyntheticBenchRecognizer(admitSyntheticBenchRecognizer(BENCH)), true);
});

test('il riconoscitore di prova smette di funzionare quando il banco si chiude, e non vale mai per dati clinici', async () => {
    const env: Record<string, string | undefined> = { ...BENCH };
    const runner = createSyntheticBenchRunner(env);
    assert.deepEqual((await runner.extract('Referto per Bea Riva.')).map((span) => [span.start, span.end]), [[12, 20]]);
    const readiness = syntheticBenchReadiness('synthetic_nonclinical', env);
    readiness.assertUnchanged();
    assert.throws(() => syntheticBenchReadiness('redacted_clinical', env), /redaction_evidence_denied/u);
    env.PORT = '3000';
    await assert.rejects(runner.extract('Referto per Bea Riva.'), /local_redaction_failed/u);
    assert.throws(() => readiness.assertUnchanged(), /readiness_changed/u);
    assert.throws(() => syntheticBenchReadiness('synthetic_nonclinical', env), /redaction_evidence_denied/u);
});
