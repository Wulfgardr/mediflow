void import.meta.url;
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mockOrdinaryModule } from '../chatgpt-execution/ordinary-module.test-support.ts';
import { emissionPlan, emissionUnit } from './emission-plan';
import type { WarmGlinerPool } from '../gliner-redaction-runner';
import { REDACTION_RUNTIME_ADAPTER, REDACTION_RUNTIME_FILES, REDACTION_RUNTIME_MODEL, REDACTION_RUNTIME_PACKAGES, REDACTION_RUNTIME_REVISION, REDACTION_RUNTIME_SCHEMA, type RedactionRuntimeIdentity } from '../redaction-runtime-identity';
mockOrdinaryModule(import.meta.url, '../gliner-redaction-runner', { namedExports: {
    readGlinerRuntimeObservation: () => null,
    createGlinerRedactionRunner: () => ({
        async extract(text: string) {
            return [...text.matchAll(/Qay Zkey|Parkinson/giu)].map(({ 0: value, index }) => ({
                type: value === 'PARKINSON' ? 'organization' : 'person',
                start: index, end: index + value.length, text: value, confidence: 1,
            }));
        },
        async close() {},
    }),
} });
const { createContentPreparation, readPreparedContent, isPreparedContentCurrent, closePreparedContent } = await import('./preparation-core');
const { readPreparedOrdinaryProfile, isPreparedOrdinaryProfileCurrent } = await import('../chatgpt-execution/ordinary-preparation');
const configuration = { pythonExecutable: '/synthetic/python', workerPath: '/synthetic/worker', modelDirectory: '/synthetic/model' };
for (const retirement of ['close', 'abort'] as const) test(`core freezes a provider-independent envelope and rejects foreign/retired handles on ${retirement}`, async () => {
    const controller = new AbortController();
    const extra = { label: 'synthetic', values: ['fixed'] };
    const job = createContentPreparation(emissionPlan([emissionUnit('Qay Zkey')]), configuration, text => ({ text, extra }), controller.signal);
    const handle = await job.ready;
    try {
        const read = readPreparedContent(handle);
        assert.throws(() => readPreparedOrdinaryProfile(handle), /ordinary_preparation_invalid/);
        assert.equal(isPreparedOrdinaryProfileCurrent(handle), false);
        const text = read.content.text as string;
        assert.equal(read.restoreText(text), 'Qay Zkey');
        assert.equal(read.payloadSha256, createHash('sha256').update(read.payload).digest('hex'));
        extra.values.push('changed');
        assert.equal(JSON.stringify(read.content), read.payload);
        assert.ok(Object.isFrozen(read.content.extra));
        assert.ok(Object.isFrozen((read.content.extra as typeof extra).values));
        for (const forged of [{}, { ...handle }, new Proxy(handle, {}), null]) {
            assert.throws(() => readPreparedContent(forged), /ai_preparation_invalid/);
            assert.equal(isPreparedContentCurrent(forged), false);
        }
        if (retirement === 'abort') controller.abort();
        else await closePreparedContent(handle);
        assert.equal(isPreparedContentCurrent(handle), false);
        assert.throws(() => readPreparedContent(handle), /ai_preparation_invalid/);
        assert.throws(() => read.restoreText(text), /ai_preparation_invalid/);
    } finally { await job.close(); }
});

test('the serialized envelope rejects a residual identifier in a nested field or key', async () => {
    const email = 'sintetico@example.invalid';
    for (const extra of [{ nested: [email] }, { [email]: true }]) {
        const job = createContentPreparation(emissionPlan([emissionUnit('Qay Zkey')]), configuration, text => ({ text, extra }));
        try { await assert.rejects(job.ready, /ai_preparation_invalid/u); } finally { await job.close(); }
    }
});

test('a clinical eponym loses its exception when another occurrence identifies an organization', async () => {
    for (const text of ['Parkinson Parkinson', 'Parkinson PARKINSON', 'PARKINSON Parkinson']) {
        const job = createContentPreparation(emissionPlan([emissionUnit(text)]), configuration, value => ({ value }));
        try {
            const read = readPreparedContent(await job.ready);
            const check = () => read.assertNoClearIdentifiers('Morbo di Parkinson');
            if (text === 'Parkinson Parkinson') assert.doesNotThrow(check);
            else assert.throws(check, /ai_preparation_invalid/u);
        } finally { await job.close(); }
    }
});

const identity = (workerSha256: string): RedactionRuntimeIdentity => ({ schema: REDACTION_RUNTIME_SCHEMA, adapter: REDACTION_RUNTIME_ADAPTER,
    model: REDACTION_RUNTIME_MODEL, revision: REDACTION_RUNTIME_REVISION, workerSha256, pythonSha256: 'b'.repeat(64),
    files: REDACTION_RUNTIME_FILES, packages: REDACTION_RUNTIME_PACKAGES });
function syntheticPool(extract: WarmGlinerPool['extract']): WarmGlinerPool {
    return { extract, size: () => 1, closeAll: async () => assert.fail('a preparation must not close the pool') };
}

test('a pooled preparation exposes the runtime identity only when every batch observed the same one', async () => {
    const same = identity('a'.repeat(64));
    for (const [observed, expected] of [
        [[same, identity('a'.repeat(64))], same], [[same, identity('c'.repeat(64))], null],
        [[same, null], null], [[null, same], null], [[null, null], null],
    ] as const) {
        const pending = [...observed];
        const pool = syntheticPool(async () => ({ spans: [], runtimeIdentity: pending.shift() ?? null }));
        const plan = emissionPlan([emissionUnit('a '.repeat(4_000)), emissionUnit('b '.repeat(4_000))]);
        const job = createContentPreparation(plan, { ...configuration, pool }, text => ({ text }));
        try {
            assert.deepEqual(readPreparedContent(await job.ready).redactionIdentity, expected);
            assert.equal(pending.length, 0);
        } finally { await job.close(); }
    }
});

test('closing or aborting a pooled preparation cancels its extraction and waits for the pool', async () => {
    for (const retirement of ['close', 'abort'] as const) {
        const controller = new AbortController();
        const started = Promise.withResolvers<void>();
        let settled = false;
        const pool = syntheticPool(async (_configuration, _text, signal) => {
            assert.ok(signal);
            const cancelled = Promise.withResolvers<void>();
            signal.addEventListener('abort', () => cancelled.resolve());
            started.resolve();
            await cancelled.promise;
            await new Promise(resolve => setTimeout(resolve, 20));
            settled = true;
            throw new Error('local_redaction_unavailable');
        });
        const job = createContentPreparation(emissionPlan([emissionUnit('Qay Zkey')]), { ...configuration, pool }, text => ({ text }), controller.signal);
        const rejected = assert.rejects(job.ready, /ai_preparation_invalid/u);
        await started.promise;
        if (retirement === 'abort') controller.abort();
        await job.close();
        assert.equal(settled, true);
        await rejected;
    }
});
