import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { buildPatientModuleRailGroups } from './patient-module-rail-mapping.ts';

const DEFAULT_SEED = 2026112994;
const seed = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const numRuns = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 100);

const destinations = [
    ['quadro', 'Quadro'], ['attenzione', 'Attenzione'], ['identita', 'Anagrafica'],
    ['clinica', 'Clinica'], ['amministrazione', 'Amministrazione'], ['parametri', 'Parametri'],
    ['terapie', 'Terapie'], ['prestazioni', 'Prestazioni'], ['protesica', 'Protesica'], ['scale', 'Scale'],
    ['documenti', 'Documenti'], ['siss', 'SISS e FSE'], ['timeline', 'Timeline'], ['diario', 'Diario'],
    ['follow-up', 'Follow-up'],
] as const;

test('property: every patient section preserves its visible destination and optional counters', () => {
    fc.assert(fc.property(fc.array(fc.option(fc.nat(50), { nil: undefined }), {
        minLength: destinations.length, maxLength: destinations.length,
    }), (counters) => {
        const items = destinations.map(([id, label], index) => ({
            href: `#${id}`, label,
            meta: counters[index] === undefined ? undefined : String(counters[index]),
        }));
        const grouped = buildPatientModuleRailGroups(items).flatMap((group) => group.items);
        assert.equal(grouped.length, items.length);
        grouped.forEach((item, index) => assert.equal(item, items[index]));
    }), { seed, numRuns, interruptAfterTimeLimit: 5000 });
});

const combinedIdentityDestinations = destinations
    .filter(([id]) => id !== 'clinica' && id !== 'amministrazione')
    .map(([id, label]) => [id, id === 'identita' ? 'Identità' : id === 'siss' ? 'SISS/FSE' : label] as const);

test('property: the combined identity rail cannot omit the clinical and administrative sections', () => {
    const counters = fc.array(fc.option(fc.nat(50), { nil: undefined }), {
        minLength: combinedIdentityDestinations.length,
        maxLength: combinedIdentityDestinations.length,
    });
    fc.assert(fc.property(counters, (values) => {
        const items = combinedIdentityDestinations.map(([id, label], index) => ({
            href: `#${id}`, label,
            meta: values[index] === undefined ? undefined : String(values[index]),
        }));
        assert.throws(() => buildPatientModuleRailGroups(items), {
            message: 'patient_module_rail_mapping_invalid:missing_item',
        });
    }), { seed, numRuns, interruptAfterTimeLimit: 5000 });
});
