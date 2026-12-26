import { demoIdentifier, expandDemoIdentifiers } from './fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { parseAgentPatientContextInput, parseAgentPatientContextRequest } from './agent-local-kit-context-contract.ts';

const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random' ? Date.now() : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? 2026120803);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 200);

const filled = fc.string({ unit: fc.constantFrom('a', 'Z', '1', ' ', '€', '\u0007'), minLength: 1, maxLength: 20 }).filter(value => /[^\s\u0007]/u.test(value));
const optional = fc.option(fc.oneof(filled, fc.constant(' '), fc.integer()), { nil: undefined });
const context = fc.record({
    patient: fc.constantFrom({}, { isAdi: true }, { isAdi: false }),
    diagnoses: fc.array(fc.record({ description: filled, code: optional, extra: optional }), { maxLength: 3 }),
    therapies: fc.array(fc.record({ drugName: filled, dosage: filled, status: fc.constantFrom('active', 'suspended', 'completed') }), { maxLength: 3 }),
    exemptions: fc.array(fc.record({ code: filled }), { maxLength: 3 }),
    allergies: fc.array(fc.record({ substance: filled, reaction: optional }), { maxLength: 3 }),
    observations: fc.array(fc.record({ display: filled, value: filled, unit: filled }), { maxLength: 3 }),
    recentNotes: fc.array(fc.record({ date: fc.constant('2026-10-01'), text: filled, title: optional }), { maxLength: 3 }),
    openCheckups: fc.array(fc.record({ title: filled }), { maxLength: 3 }),
});

test('un contesto ben formato è accettato con gli stessi elementi, senza campi opzionali vuoti o estranei', () => {
    fc.assert(fc.property(context, value => {
        const parsed = parseAgentPatientContextInput(JSON.parse(JSON.stringify(value)));
        assert.ok(parsed);
        assert.equal(parsed.diagnoses.length, value.diagnoses.length);
        assert.ok(parsed.diagnoses.every(item => !('extra' in item) && item.code !== '' && !item.description.includes('\u0007')));
        assert.ok(parsed.allergies.every(item => item.reaction === undefined || item.reaction.trim() === item.reaction && item.reaction !== ''));
    }), { seed: SEED, numRuns: NUM_RUNS });
});

test('una chiave estranea in cima o nel paziente rifiuta il contesto', () => {
    fc.assert(fc.property(context, fc.constantFrom('cfHash', 'firstName', 'birthYear'), (value, key) => {
        assert.equal(parseAgentPatientContextInput({ ...value, [key]: 'x' }), null);
        assert.equal(parseAgentPatientContextInput({ ...value, patient: { ...value.patient, [key]: 'x' } }), null);
    }), { seed: SEED, numRuns: NUM_RUNS });
});

test('la richiesta passa solo se il codice fiscale della fonte coincide con quello dell’identità', () => {
    const identity = { firstName: 'Xdemo', lastName: 'Zcase', taxCode: demoIdentifier(1), birthDate: null, address: null, phone: null, caregiver: null };
    fc.assert(fc.property(context, fc.constantFrom(demoIdentifier(1).toLowerCase(), expandDemoIdentifiers(' CF_TEST_00000001 '), demoIdentifier(5)), (value, sourceTaxCode) => {
        const parsed = parseAgentPatientContextRequest({ context: value, identity, sourceTaxCode });
        assert.equal(parsed?.sourceTaxCode ?? null, sourceTaxCode === demoIdentifier(5) ? null : demoIdentifier(1));
    }), { seed: SEED, numRuns: NUM_RUNS });
});

test('nessun valore arbitrario fa lanciare i lettori del contesto', () => {
    fc.assert(fc.property(fc.anything(), value => {
        parseAgentPatientContextInput(value);
        parseAgentPatientContextRequest(value);
    }), { seed: SEED, numRuns: NUM_RUNS });
});
