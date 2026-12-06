import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDossierStepEntriesRequest, type DossierStepEntriesRequest, type DossierStepEntriesRequestStep } from '../domain/documents/dossier-step-entries-contract.ts';
import { isSyntheticStepRequest, SYNTHETIC_STEP_DOCUMENTS, syntheticStepSource } from './synthetic-step-documents.ts';

function registered(name: typeof SYNTHETIC_STEP_DOCUMENTS[number]): DossierStepEntriesRequest {
    const source = syntheticStepSource(name);
    const built = buildDossierStepEntriesRequest(source.map, source);
    assert.equal(built.kind, 'request');
    return (built as Extract<typeof built, { kind: 'request' }>).request;
}

test('è sintetica solo una richiesta che coincide per intero, campo per campo, con una delle richieste di prova registrate', () => {
    for (const name of SYNTHETIC_STEP_DOCUMENTS) assert.equal(isSyntheticStepRequest(registered(name)), true, name);
    const base = registered('referto-endocrinologia');
    const other = registered('dimissione-cardiologia');
    const fields = {
        schemaVersion: 'mediflow.dossier.step-entries.request.v0',
        sourceSha256: other.sourceSha256,
        documentType: 'Diabete tipo 2, HbA1c 9,1%',
        documentDate: '2026-02-08',
        steps: other.steps,
    } satisfies Record<keyof DossierStepEntriesRequest, unknown>;
    assert.deepEqual(Object.keys(base).sort(), Object.keys(fields).sort(), 'Un campo nuovo della richiesta va aggiunto qui e deve entrare nella decisione della classe.');
    for (const [key, value] of Object.entries(fields)) {
        assert.equal(isSyntheticStepRequest({ ...base, [key]: value } as DossierStepEntriesRequest), false, key);
        const without: Record<string, unknown> = { ...base };
        delete without[key];
        assert.equal(isSyntheticStepRequest(without as DossierStepEntriesRequest), false, `${key} assente`);
    }
    const step = base.steps[1];
    const stepFields = { ref: other.steps[0].ref === step.ref ? '9.9' : other.steps[0].ref, text: `${step.text} Bea Riva.` } satisfies Record<keyof DossierStepEntriesRequestStep, string>;
    assert.deepEqual(Object.keys(step).sort(), Object.keys(stepFields).sort(), 'Un campo nuovo del passo va aggiunto qui e deve entrare nella decisione della classe.');
    for (const [key, value] of Object.entries(stepFields)) {
        const steps = base.steps.map((candidate, index) => index === 1 ? { ...candidate, [key]: value } : candidate);
        assert.equal(isSyntheticStepRequest({ ...base, steps }), false, `passo.${key}`);
    }
    assert.equal(isSyntheticStepRequest({ ...base, steps: [...base.steps, base.steps[0]] }), false, 'passo in più');
    assert.equal(isSyntheticStepRequest({ ...base, steps: base.steps.slice(1) }), false, 'passo in meno');
    assert.equal(isSyntheticStepRequest({ ...base, extra: 'campo in più' } as DossierStepEntriesRequest), false, 'campo in più');
    const json = JSON.parse(JSON.stringify(base)) as DossierStepEntriesRequest;
    assert.equal(isSyntheticStepRequest({ ...base, documentType: 'Diabete tipo 2', toJSON: () => json } as DossierStepEntriesRequest), false, 'toJSON sulla richiesta');
    assert.equal(isSyntheticStepRequest({ ...base, steps: Object.assign([{ ref: '1', text: 'Bea Riva, 1948-03-17' }], { toJSON: () => json.steps }) }), false, 'toJSON sui passi');
});
