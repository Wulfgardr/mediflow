import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { SETTINGS_SECTIONS, searchSettingsNav, settingsRoutePath } from './settings-navigation.ts';
import { LEGACY_SETTINGS_MOVES, LEGACY_SETTINGS_SEARCH_TERMS } from './settings-navigation.test-support.ts';

const DEFAULT_SEED = 2026112991;
const seed = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const numRuns = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 100);

const legacyTerms = Object.entries(LEGACY_SETTINGS_SEARCH_TERMS).flatMap(([route, terms]) => terms.map(term => ({ route: LEGACY_SETTINGS_MOVES[route] ?? route, term })));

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

test('property: every previous label or keyword finds its page across case and spacing', () => {
    fc.assert(fc.property(fc.constantFrom(...legacyTerms), fc.boolean(), fc.integer({ min: 0, max: 4 }), ({ route, term }, upper, padding) => {
        const query = ' '.repeat(padding) + (upper ? term.toUpperCase() : term.toLowerCase()) + ' '.repeat(padding);
        assert.ok(searchSettingsNav(query, 20).some(({ item }) => settingsRoutePath(item) === route), `${query} → ${route}`);
    }), { seed: seed + 1, numRuns: Math.max(numRuns, legacyTerms.length * 2), interruptAfterTimeLimit: 5000 });
});

test('property: the product name Intelligence Fabric still leads to its page', () => {
    fc.assert(fc.property(fc.boolean(), fc.integer({ min: 0, max: 4 }), (upper, padding) => {
        const productName = 'Intelligence Fabric';
        const query = ' '.repeat(padding) + (upper ? productName.toUpperCase() : productName.toLowerCase());
        assert.equal(searchSettingsNav(query)[0]?.item.href, '/settings/intelligenza');
    }), { seed: seed + 2, numRuns, interruptAfterTimeLimit: 5000 });
});

test('property: the overview then exactly seven first-view sections lead the default results', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 20 }), fc.integer({ min: 0, max: 6 }), (limit, spaces) => {
        const matches = searchSettingsNav(' '.repeat(spaces), limit);
        assert.equal(matches[0]?.item.href, '/settings');
        assert.ok(matches.length <= limit);
        assert.equal(SETTINGS_SECTIONS.length, 7);
        assert.ok(matches.slice(1, 8).every(({ parent }) => parent === null));
    }), { seed: seed + 3, numRuns, interruptAfterTimeLimit: 5000 });
});
