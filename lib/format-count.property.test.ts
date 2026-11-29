import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { formatCountLabel } from './format-count.ts';

const DEFAULT_SEED = 2026112992;
const seed = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const numRuns = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 100);
const format = new Intl.NumberFormat('it-IT');
const counts = fc.oneof(fc.constantFrom(0, 1), fc.integer({ min: 2, max: 999_999 }));
const nouns = fc.constantFrom(
    { singular: 'voce', plural: 'voci' },
    { singular: 'scheda', plural: 'schede' },
    { singular: 'misura', plural: 'misure' },
);

test('property: count templates substitute every placeholder and choose the right inflection', () => {
    fc.assert(fc.property(counts, nouns, fc.constantFrom('Totale', 'Letti'), (count, noun, prefix) => {
        const value = format.format(count);
        assert.equal(formatCountLabel(count, `${prefix} {count} ${noun.singular} di {count}`,
            `${prefix} {count} ${noun.plural} di {count}`, { template: true }),
        `${prefix} ${value} ${count === 1 ? noun.singular : noun.plural} di ${value}`);
        assert.equal(formatCountLabel(count, noun.singular, noun.plural),
            `${value} ${count === 1 ? noun.singular : noun.plural}`);
    }), { seed, numRuns, interruptAfterTimeLimit: 5000 });
});
