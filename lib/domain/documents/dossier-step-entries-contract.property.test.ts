import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
    DOSSIER_STEP_ENTRY_INFORMANTS, DOSSIER_STEP_ENTRY_KINDS, DOSSIER_STEP_ENTRY_STATUSES, DOSSIER_STEP_ENTRY_SUBJECTS,
    parseDossierStepEntriesResponse,
} from './dossier-step-entries-contract.ts';

const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random' ? Date.now() : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? 2026120802);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 300);

const filled = (max: number) => fc.string({ minLength: 1, maxLength: max }).filter(value => value.trim() !== '');
const entry = fc.constantFrom(...DOSSIER_STEP_ENTRY_KINDS).chain(kind => fc.record({
    kind: fc.constant(kind),
    concept: filled(160),
    subject: fc.constantFrom(...DOSSIER_STEP_ENTRY_SUBJECTS),
    reportedBy: fc.constantFrom(...DOSSIER_STEP_ENTRY_INFORMANTS),
    status: fc.constantFrom(...DOSSIER_STEP_ENTRY_STATUSES[kind]),
    eventDate: fc.string({ maxLength: 32 }),
    dose: fc.string({ maxLength: 80 }),
    steps: fc.array(filled(160), { minLength: 1, maxLength: 12 }),
}));
const response = fc.record({ abstention: fc.constant('none'), documentDate: fc.string({ maxLength: 32 }), entries: fc.array(entry, { maxLength: 6 }) });

test('ogni risposta ben formata è accettata uguale da oggetto e da JSON', () => {
    fc.assert(fc.property(response, value => {
        const parsed = parseDossierStepEntriesResponse(value);
        assert.ok(parsed.ok);
        assert.deepEqual(parseDossierStepEntriesResponse(JSON.stringify(value)), parsed);
        assert.equal(parsed.response.entries.length, value.entries.length);
        assert.ok(parsed.response.entries.every(item => Object.isFrozen(item) && Object.isFrozen(item.steps)));
    }), { seed: SEED, numRuns: NUM_RUNS });
});

test('uno stato che non appartiene al tipo della voce rende la voce non valida', () => {
    const statuses = [...new Set(Object.values(DOSSIER_STEP_ENTRY_STATUSES).flat())];
    fc.assert(fc.property(response, entry, fc.constantFrom(...statuses), (value, item, status) => {
        fc.pre(!DOSSIER_STEP_ENTRY_STATUSES[item.kind].some(allowed => allowed === status));
        assert.deepEqual(parseDossierStepEntriesResponse({ ...value, entries: [...value.entries, { ...item, status }] }), { ok: false, error: 'entry_invalid' });
    }), { seed: SEED, numRuns: NUM_RUNS });
});

test('una chiave in più nella risposta o in una voce chiude la lettura', () => {
    fc.assert(fc.property(response, entry, (value, item) => {
        assert.deepEqual(parseDossierStepEntriesResponse({ ...value, extra: 1 }), { ok: false, error: 'unexpected_fields' });
        assert.deepEqual(parseDossierStepEntriesResponse({ ...value, entries: [{ ...item, extra: 1 }] }), { ok: false, error: 'entry_invalid' });
    }), { seed: SEED, numRuns: NUM_RUNS });
});
