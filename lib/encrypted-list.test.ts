import test from 'node:test';
import assert from 'node:assert/strict';
import { readEncryptedList } from './encrypted-list.ts';
import { LEGACY_LOCKED_DATA_PLACEHOLDER, LOCKED_DATA_PLACEHOLDER } from './locked-field-guard.ts';

test('an absent list is empty, a list is itself, anything else is unreadable', () => {
    assert.deepEqual(readEncryptedList(undefined), []);
    assert.deepEqual(readEncryptedList(null), []);
    const list = [{ code: 'BA00', canonicalUri: 'urn:mediflow:sintetico:BA00' }];
    assert.equal(readEncryptedList(list), list);
    for (const value of [LOCKED_DATA_PLACEHOLDER, LEGACY_LOCKED_DATA_PLACEHOLDER, 'ENC:a:b', { code: 'BA00' }, 3]) assert.equal(readEncryptedList(value), null);
});
