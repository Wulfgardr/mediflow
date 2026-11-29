import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { searchSettingsNav } from './settings-navigation.ts';

const DEFAULT_SEED = 2026112991;
const seed = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const numRuns = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 100);

test('property: quick-jump finds the WHO catalogue across acronyms, case and spacing', () => {
    fc.assert(fc.property(
        fc.constantFrom('WHO', 'OMS', 'ICD-11', 'terminologia', 'icd11'),
        fc.boolean(),
        fc.integer({ min: 0, max: 4 }),
        (keyword, upper, padding) => {
            const query = ' '.repeat(padding) + (upper ? keyword.toUpperCase() : keyword.toLowerCase());
            assert.ok(searchSettingsNav(query, 20).some(({ item, matchedLabel }) =>
                item.href === '/settings/repertori' && matchedLabel.toLowerCase() === keyword.toLowerCase()));
        },
    ), { seed, numRuns, interruptAfterTimeLimit: 5000 });
});

test('property: quick-jump names the Fabric destination when searched by its product name', () => {
    fc.assert(fc.property(fc.boolean(), fc.integer({ min: 0, max: 4 }), (upper, padding) => {
        const productName = 'Intelligence Fabric';
        const query = ' '.repeat(padding) + (upper ? productName.toUpperCase() : productName.toLowerCase());
        assert.equal(searchSettingsNav(query).find(({ item }) => item.id === 'ai-fabric')?.item.label, productName);
    }), { seed: seed + 1, numRuns, interruptAfterTimeLimit: 5000 });
});

test('property: the workstation overview stays the first default result at every nonzero limit', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 20 }), fc.integer({ min: 0, max: 6 }), (limit, spaces) => {
        const matches = searchSettingsNav(' '.repeat(spaces), limit);
        assert.equal(matches[0]?.item.href, '/settings');
        assert.ok(matches.length <= limit);
    }), { seed: seed + 2, numRuns, interruptAfterTimeLimit: 5000 });
});
