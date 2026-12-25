import assert from 'node:assert/strict';
import test from 'node:test';
import { encryptData, generateMasterKey } from './security/security';

test('ApiTable reuses only a confirmed representation and retires outstanding reads with their scope', async t => {
    const cookieStore = new EventTarget();
    const browser = Object.assign(new EventTarget(), { cookieStore });
    Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
    const { db } = await import('./db');
    const { prefetchWorkspacePatientDirectory, readWorkspacePatientDirectory } = await import('./workspace-patient-directory');
    const { checkAuthHealthRequest } = await import('./security/client-auth-api');
    const { notifyDbChange } = await import('./live-query');
    const doc = { cookie: 'ambulatory_id=first' };
    Object.defineProperty(globalThis, 'document', { value: doc, configurable: true });
    t.after(() => { db.setKey(null); Reflect.deleteProperty(globalThis, 'document'); Reflect.deleteProperty(globalThis, 'window'); });
    const tags: (string | null)[] = [];
    let authority = '"first-session"';
    let sealed = '';
    let response: () => Response | Promise<Response> = () => Response.json([{ id: 'one', notes: sealed, createdAt: '2026-01-02T00:00:00.000Z' }], { headers: { ETag: 'W/"v1"' } });
    t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
        if (url === '/api/auth/check') return Response.json({ status: 'ok', archiveGeneration: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
            { headers: { ETag: authority } });
        assert.equal(init.cache, 'no-store');
        tags.push(new Headers(init.headers).get('If-None-Match'));
        return response();
    });
    const key = await generateMasterKey();
    const { iv, data } = await encryptData('Nota sintetica', key);
    sealed = `ENC:${iv}:${data}`;
    const decrypts = t.mock.method(globalThis.crypto.subtle, 'decrypt');
    db.setKey(key);
    await checkAuthHealthRequest();
    const { beginPatientOpening, readPatientSection } = await import('./patient-opening');
    const original = response;
    const calls: string[] = [];
    const detail = t.mock.method(db.patients, 'get', async (id: string) => {
        calls.push(id);
        return { id };
    });
    response = () => Response.json([]);
    beginPatientOpening('one');
    assert.equal((await readPatientSection('one', 'patient'))?.id, 'one');
    assert.deepEqual(calls, ['one']);
    await readPatientSection('one', 'patient');
    beginPatientOpening('two');
    assert.equal((await readPatientSection('other', 'patient'))?.id, 'other');
    notifyDbChange('patients');
    await readPatientSection('two', 'patient');
    assert.deepEqual(calls, ['one', 'one', 'two', 'other', 'two']);
    for (const change of [() => browser.dispatchEvent(new Event('pagehide')), () => db.setKey(null), () => { doc.cookie = 'ambulatory_id=other'; }]) {
        beginPatientOpening('one');
        const late = readPatientSection('one', 'patient');
        change();
        await assert.rejects(late, { name: 'AbortError' });
        doc.cookie = 'ambulatory_id=first';
        db.setKey(key);
    }
    detail.mock.restore();
    tags.length = 0;
    response = original;
    const read = () => db.patients.query({ metadataOnly: true }).toArray({ rejectAuthUnavailable: true });
    const session = db.getSessionReadSignal();
    await prefetchWorkspacePatientDirectory(session);
    assert.deepEqual(tags, []);
    const [first] = await read();
    assert.ok(first);
    assert.equal(first.notes, 'Nota sintetica');
    assert.ok(first.createdAt instanceof Date);
    first.createdAt.setTime(0);
    assert.equal(decrypts.mock.callCount(), 1);
    first.id = 'changed-by-caller';
    const hit = () => new Response(null, { status: 304, headers: { ETag: 'W/"v1"' } });
    response = hit;
    const [cached] = await read();
    assert.ok(cached);
    assert.equal(cached.createdAt?.toISOString(), '2026-01-02T00:00:00.000Z');
    assert.deepEqual([cached.id, cached.notes], ['one', 'Nota sintetica']);
    cached.notes = 'changed-by-caller';
    assert.equal((await read())[0]?.notes, 'Nota sintetica');
    assert.equal(decrypts.mock.callCount(), 1);
    assert.deepEqual(tags, [null, 'W/"v1"', 'W/"v1"']);
    notifyDbChange('entries');
    await read();
    assert.equal(tags.at(-1), 'W/"v1"');
    notifyDbChange('patients');
    response = () => Response.json([{ id: 'one', notes: sealed }], { headers: { ETag: 'W/"v1"' } });
    await read();
    assert.equal(tags.at(-1), null);
    response = hit;
    const before = tags.length;
    const validating = Promise.withResolvers<Response>();
    response = () => validating.promise;
    const prefetch = prefetchWorkspacePatientDirectory(session);
    const visit = readWorkspacePatientDirectory(session);
    assert.deepEqual(tags.slice(before), ['W/"v1"']);
    validating.resolve(hit());
    await prefetch;
    assert.equal((await visit)[0].id, 'one');
    assert.equal(tags.length, before + 1);
    response = () => new Response(null, { status: 304, headers: { ETag: 'W/"wrong"' } });
    await assert.rejects(read(), /validator/);
    await assert.rejects(db.patients.query({ limit: 1 }).toArray(), /validator/);
    assert.equal(tags.at(-1), null);
    response = () => new Response(null, { status: 401 });
    await assert.rejects(read(), /Authenticated list unavailable/);
    for (const change of ['cookie', 'cookie-event', 'pagehide', 'archive', 'lock', 'authority'] as const) {
        response = () => Response.json([{ id: 'current' }], { headers: { ETag: 'W/"v1"' } });
        assert.equal((await read())[0].id, 'current');
        assert.equal(tags.at(-1), null);
        const pending = Promise.withResolvers<Response>();
        response = () => pending.promise;
        const delayed = read();
        assert.equal(tags.at(-1), 'W/"v1"');
        if (change === 'cookie') doc.cookie = 'ambulatory_id=second';
        if (change === 'cookie-event') {
            cookieStore.dispatchEvent(Object.assign(new Event('change'), { changed: [{ name: 'ambulatory_id' }], deleted: [] }));
        }
        if (change === 'pagehide') browser.dispatchEvent(new Event('pagehide'));
        if (change === 'archive') browser.dispatchEvent(new Event('mediflow:archive-replaced'));
        if (change === 'lock') { db.setKey(null); db.setKey(key); }
        if (change === 'authority') { authority = '"second-session"'; await checkAuthHealthRequest(); }
        pending.resolve(hit());
        await assert.rejects(delayed, { name: 'AbortError' });
    }

    doc.cookie = 'ambulatory_id=first';
    const slow1 = Promise.withResolvers<Response>();
    const fast2 = Promise.withResolvers<Response>();
    let step = 0;
    response = () => {
        step++;
        if (step === 1) return slow1.promise;
        if (step === 2) return fast2.promise;
        return new Response(null, { status: 304, headers: { ETag: 'W/"v2"' } });
    };
    const r1 = read();
    notifyDbChange('patients');
    const r2 = read();
    fast2.resolve(Response.json([{ id: 'fresh' }], { headers: { ETag: 'W/"v2"' } }));
    assert.equal((await r2)[0]?.id, 'fresh');
    slow1.resolve(Response.json([{ id: 'stale' }], { headers: { ETag: 'W/"v1"' } }));
    assert.equal((await r1)[0]?.id, 'stale');
    const r3 = await read();
    assert.equal(tags.at(-1), 'W/"v2"');
    assert.equal(r3[0]?.id, 'fresh');
});
