import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { SUPPORTED_OLLAMA_LOCALITY_VERSIONS } from './ollama-locality.ts';

const retained = fc.subarray(['0.33.3', '0.34.2', '0.40.4']);

for (const version of ['0.40.5', '0.40.6', '0.40.16']) {
    test(`property: local runtime support text retains ${version} and earlier qualified versions`, () => {
        const supported = new Set(SUPPORTED_OLLAMA_LOCALITY_VERSIONS.match(/\b\d+\.\d+\.\d+\b/g));
        fc.assert(fc.property(retained, (previous) => {
            for (const release of [...previous, version]) assert.ok(supported.has(release), release);
        }), { seed: 2026113001, numRuns: 16 });
    });
}
