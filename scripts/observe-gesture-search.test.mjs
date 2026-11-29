import assert from 'node:assert/strict';
import test from 'node:test';
import { installSearchObservation } from './observe-gesture-search.mjs';

test('the DOM and frame clocks stop in the browser before the reader runs', () => {
  let now = 100;
  let input;
  let mutate;
  let disconnected = false;
  let visible = false;
  const frames = [];
  let count = '3.000 risultati';
  const worklist = {
    querySelector(selector) {
      return selector === '.row[data-patient-id="synthetic-id"]'
        ? { getBoundingClientRect: () => ({ height: visible ? 40 : 0 }) } : null;
    },
    querySelectorAll: () => [{ textContent: count, getBoundingClientRect: () => ({ height: 20 }) }],
  };
  const browser = {
    performance: { now: () => now },
    requestAnimationFrame: callback => frames.push(callback),
    document: {
      addEventListener(event, callback) { if (event === 'input') input = callback; },
      querySelector: () => worklist,
    },
    MutationObserver: class {
      constructor(callback) { mutate = callback; }
      observe() {}
      disconnect() { disconnected = true; }
    },
  };
  installSearchObservation({ input: '#search', row: '.row', worklist: '.list' }, browser);
  browser.searchObservation.arm('synthetic-id');
  input({ target: { matches: selector => selector === '#search' } });
  now = 102;
  mutate();
  assert.equal(browser.searchObservation.sample, null);
  now = 106;
  count = '1 risultato';
  visible = true;
  mutate();
  assert.equal(browser.searchObservation.sample, null);
  now = 110;
  frames.shift()();
  assert.equal(browser.searchObservation.sample, null);
  now = 126;
  frames.shift()();
  now = 145;
  assert.deepEqual(browser.searchObservation.sample, { ms: 6, frameMs: 26 });
  assert.equal(disconnected, true);
});
