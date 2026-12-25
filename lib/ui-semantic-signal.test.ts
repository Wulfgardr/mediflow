
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  catalogMatchStatusSignal,
  catalogFreshnessSignal,
  resolveSemanticSignal,
} from './ui-semantic-signal.ts';

test('preserva i segnali clinici della freshness', () => {
  assert.equal(catalogFreshnessSignal('fresh'), 'success');
  assert.equal(catalogFreshnessSignal('stale'), 'warning');
  assert.equal(catalogFreshnessSignal('broken'), 'critical');
  assert.equal(catalogFreshnessSignal('off'), 'neutral');
  assert.equal(catalogFreshnessSignal('n-a'), 'neutral');
});

test('mantiene da codificare in warning anche senza corrispondenza di catalogo', () => {
  assert.equal(catalogMatchStatusSignal('matched'), 'success');
  assert.equal(catalogMatchStatusSignal('unmatched'), 'warning');
  assert.equal(catalogMatchStatusSignal('not_found'), 'warning');
  assert.equal(catalogMatchStatusSignal('candidate'), 'neutral');
  assert.equal(catalogMatchStatusSignal('manual'), 'neutral');
});

test('mantiene gli alias legacy senza neutralizzare i segnali', () => {
  assert.equal(resolveSemanticSignal('blue'), 'neutral');
  assert.equal(resolveSemanticSignal('green'), 'success');
  assert.equal(resolveSemanticSignal('yellow'), 'warning');
  assert.equal(resolveSemanticSignal('coral'), 'critical');
  assert.equal(resolveSemanticSignal('violet'), 'plum');
});
