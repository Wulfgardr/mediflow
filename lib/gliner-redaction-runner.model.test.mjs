import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const modelHome = process.env.MEDIFLOW_CB_MODEL_HOME;
const skip = process.platform !== 'darwin' ? 'solo macOS'
    : !modelHome ? 'MEDIFLOW_CB_MODEL_HOME non impostato: indica il runtime GLiNER locale già installato'
        : !path.isAbsolute(modelHome) ? 'MEDIFLOW_CB_MODEL_HOME deve essere un percorso assoluto' : false;

test('GLiNER reale carica i pesi nel recinto e completa la prima inferenza', { skip, timeout: 180_000 }, async () => {
    const { createGlinerRedactionRunner, readGlinerRuntimeObservation } = await import(pathToFileURL(path.resolve('lib/gliner-redaction-runner.ts')).href);
    const before = readdirSync(tmpdir()).filter(name => name.startsWith('mediflow-gliner-')).sort();
    const runner = createGlinerRedactionRunner({
        pythonExecutable: path.join(modelHome, 'venv/bin/python'),
        modelDirectory: path.join(modelHome, 'model'),
        workerPath: path.resolve('scripts/gliner-redaction-worker.py'),
    });
    const sentence = 'Persona: Marta Valli. Nascita: 17/04/1972.';
    try {
        const entities = await runner.extract(sentence);
        assert.equal(readGlinerRuntimeObservation(runner)?.model, 'gliner2-pii');
        const nameStart = sentence.indexOf('Marta Valli');
        assert.ok(entities.some(entity => entity.type === 'person' && entity.start <= nameStart && entity.end >= nameStart + 'Marta Valli'.length));
    } finally {
        await runner.close();
    }
    assert.deepEqual(readdirSync(tmpdir()).filter(name => name.startsWith('mediflow-gliner-')).sort(), before);
});
