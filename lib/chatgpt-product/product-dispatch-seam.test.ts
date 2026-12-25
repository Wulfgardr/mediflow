import assert from 'node:assert/strict';
import { test } from 'node:test';
const { selectProductOption } = await import('./product-dispatch-seam.ts');
const { createProductFixture } = await import('./product-production.test.ts');
test('selectProductOption accepts only choices from a ready qualified catalog', async t => {
    const f = createProductFixture(t); const snapshot = await f.ready();
    const choice = snapshot.catalog!.choices[0]; const request = selectProductOption(snapshot, choice.optionId);
    assert.deepEqual(request, { modelOptionId: choice.optionId, expectedCatalogRevision: snapshot.catalog!.revision });
    assert.throws(() => selectProductOption({ ...snapshot, state: 'held' }, choice.optionId));
    assert.throws(() => selectProductOption(snapshot, 'arbitrary-model'));
});
