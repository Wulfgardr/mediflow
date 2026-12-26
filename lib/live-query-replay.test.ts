import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Observation } from './db';
import { notifyDbChange, useLiveQueryState, type LiveQueryState } from './live-query';

test('StrictMode starts one read and keeps refresh, scoped changes and page restoration live', async t => {
    const browser = Object.assign(new EventTarget(), { HTMLIFrameElement: class {} });
    const ownerDocument = Object.assign(new EventTarget(), { defaultView: browser });
    const container = Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', ownerDocument });
    Object.assign(globalThis, { window: browser, IS_REACT_ACT_ENVIRONMENT: true });
    const root = Reflect.apply(createRoot, undefined, [container]);
    t.after(async () => {
        await act(async () => root.unmount());
        Reflect.deleteProperty(globalThis, 'window');
        Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
    });
    let state: LiveQueryState<number>;
    let reads = 0;
    const failure = new Error('unavailable');
    function Probe() {
        state = useLiveQueryState(() => {
            if (++reads === 3) throw failure;
            return reads;
        }, [], undefined, ['entries']);
        return null;
    }
    await act(async () => root.render(createElement(StrictMode, null, createElement(Probe))));
    assert.equal(reads, 1);
    await act(async () => notifyDbChange('patients'));
    assert.equal(reads, 1);
    await act(async () => notifyDbChange('entries'));
    assert.equal(reads, 2);
    const log = t.mock.method(console, 'error', () => {});
    await act(async () => state.refresh());
    assert.equal(reads, 3);
    assert.deepEqual([state!.data, state!.error, state!.loading], [2, failure, false]);
    log.mock.restore();
    browser.dispatchEvent(new Event('pagehide'));
    await act(async () => state.refresh());
    assert.equal(reads, 3);
    await act(async () => { browser.dispatchEvent(new Event('pageshow')); });
    assert.equal(reads, 4);
    assert.deepEqual([state!.data, state!.error, state!.loading], [4, null, false]);
});

test('measureSeries indexes a snapshot once and separates patients, codes and units', async t => {
    const css = registerHooks({
        load(url, context, next) {
            if (url.endsWith('.module.css')) return { shortCircuit: true, format: 'commonjs', source: 'module.exports = {}' };
            return next(url, context);
        },
    });
    t.after(() => css.deregister());
    const { measureSeries } = await import('../components/measure-trend');
    const point = (time: number, extra: Partial<Observation> = {}): Observation => ({
        id: String(time), patientId: 'a', codeSystem: 'LOINC', code: 'x', display: 'X',
        unitSystem: 'UCUM', unitCode: 'g', observedAt: new Date(time), createdAt: new Date(time), value: time, ...extra,
    });
    let visits = 0;
    const items = [
        ...Array.from({ length: 10 }, (_, i) => point(10 - i)),
        point(11, { deletedAt: new Date(12) }), point(12, { patientId: 'b' }),
        point(13, { code: 'y', value: '1,5' }), point(14, { unitCode: 'kg' }),
        point(15, { value: 'unknown' }), point(16, { observedAt: new Date(NaN) }),
    ];
    const snapshot = new Proxy(items, {
        get(target, key, receiver) {
            if (key === '0') visits++;
            return Reflect.get(target, key, receiver);
        },
    });
    assert.deepEqual(measureSeries(snapshot, '10').map(p => p.value), [4, 5, 6, 7, 8, 9, 10, null]);
    assert.deepEqual(measureSeries(snapshot, '13'), [{ time: 13, value: 1.5 }]);
    assert.deepEqual(measureSeries(snapshot, 'missing'), []);
    assert.deepEqual(measureSeries([point(1, { value: 'unknown' }), point(2, { value: '4.853', refLow: '13', refHigh: '150' })], '2'), []);
    assert.equal(visits, 1);
    assert.deepEqual(measureSeries([point(1), ...Array.from({ length: 8 }, (_, index) => point(index + 2, { value: 'unknown' }))], '9'), []);
    assert.equal(measureSeries([...items, point(17)], '10').at(-1)?.value, 17);
    const stored = ['1,250', '4.853', '2,341', '9,340'].map((value, index) => point(index + 1, { value, refLow: '0.270', refHigh: '4.200' }));
    assert.deepEqual(measureSeries(stored, '3').map(p => p.value), [1.25, null, 2.341, 9.34]);
});
