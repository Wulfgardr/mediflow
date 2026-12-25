import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { generateMasterKey } from '@/lib/security/security';
import type { PatientLookupRow } from '@/lib/db';

const privacyState = { isPrivacyMode: false };
const liveQueryState: { data: readonly PatientLookupRow[] | null; error: unknown; loading: boolean } = {
    data: null,
    error: null,
    loading: false,
};

registerHooks({
    resolve: (specifier, context, next) => {
        if (specifier === 'next/link' || specifier === 'next/navigation') {
            return { url: `test-stub:///${specifier}`, shortCircuit: true };
        }
        return next(specifier, context);
    },
    load: (url, context, next) => {
        if (url.endsWith('.module.css')) return { format: 'commonjs', shortCircuit: true, source: 'module.exports = {};' };
        if (url === 'test-stub:///next/link') {
            return {
                format: 'module', shortCircuit: true,
                source: 'import { createElement } from "react"; export default function Link({ href, children, prefetch: _p, onNavigate: _n, ...props }) { return createElement("a", { href, ...props }, children); }',
            };
        }
        if (url === 'test-stub:///next/navigation') {
            return { format: 'module', shortCircuit: true, source: 'export const useRouter = () => ({ prefetch() {}, push() {} });' };
        }
        if (url.endsWith('/components/privacy-provider.tsx')) {
            return {
                format: 'module', shortCircuit: true,
                source: 'export const usePrivacy = () => globalThis.__cmdkPrivacyState; export const usePrivacyOptional = () => globalThis.__cmdkPrivacyState;',
            };
        }
        if (url.endsWith('/lib/territorial-pack-client.ts')) {
            return { format: 'module', shortCircuit: true, source: 'export const useTerritorialPacks = () => ({ lombardy: false });' };
        }
        if (url.endsWith('/hooks/use-siss-handoff.ts')) {
            return { format: 'module', shortCircuit: true, source: 'export const useSissHandoff = () => ({ launch: async () => {} });' };
        }
        if (url.endsWith('/lib/live-query.ts')) {
            return {
                format: 'module', shortCircuit: true,
                source: 'export const notifyDbChange = () => {}; export const subscribeDbChange = () => () => {}; export const useLiveQuery = () => []; export const useLiveQueryState = () => globalThis.__cmdkLiveQueryState;',
            };
        }
        return next(url, context);
    },
});

Object.assign(globalThis, { __cmdkPrivacyState: privacyState, __cmdkLiveQueryState: liveQueryState });

test('listPatientLookup reads lookup rows without decrypting and rejects every save attempt', async t => {
    const cookieStore = new EventTarget();
    const browser = Object.assign(new EventTarget(), { cookieStore });
    Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
    const doc = { cookie: 'ambulatory_id=unit-a' };
    Object.defineProperty(globalThis, 'document', { value: doc, configurable: true });
    const { db } = await import('@/lib/db');
    t.after(() => {
        db.setKey(null);
        Reflect.deleteProperty(globalThis, 'document');
        Reflect.deleteProperty(globalThis, 'window');
    });

    const requestedUrls: string[] = [];
    let writeFetches = 0;
    let listResponse = (): Response => Response.json([
        { id: 'p-1', firstName: 'Alex', lastName: 'Zero', taxCode: 'SYNTH00000000001', isArchived: false, deletedAt: null },
        { id: 'p-2', firstName: 'Alex', lastName: 'Zero', taxCode: 'SYNTH00000000002', isArchived: false, deletedAt: null },
    ], { headers: { ETag: 'W/"lookup-1"' } });

    t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) => {
        if (init?.method && init.method !== 'GET') writeFetches++;
        if (url === '/api/auth/check') {
            return Response.json({ status: 'ok', archiveGeneration: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, { headers: { ETag: '"session-1"' } });
        }
        requestedUrls.push(url);
        return listResponse();
    });

    const key = await generateMasterKey();
    const decrypts = t.mock.method(globalThis.crypto.subtle, 'decrypt');
    db.setKey(key);
    const { checkAuthHealthRequest } = await import('@/lib/security/client-auth-api');
    await checkAuthHealthRequest();

    const rows = await db.listPatientLookup({ rejectAuthUnavailable: true });
    assert.deepEqual(requestedUrls, ['/api/patients?lookup=true']);
    assert.equal(decrypts.mock.callCount(), 0);
    assert.equal(rows.length, 2);
    const first = rows[0];
    assert.ok(first);
    assert.equal(Object.isFrozen(first), true);

    listResponse = () => new Response(null, { status: 304, headers: { ETag: 'W/"lookup-1"' } });
    const cachedRows = await db.listPatientLookup({ rejectAuthUnavailable: true });
    assert.equal(cachedRows.length, 2);
    const firstCached = cachedRows[0];
    assert.ok(firstCached);
    assert.equal(Object.isFrozen(firstCached), true);
    assert.equal(decrypts.mock.callCount(), 0);

    for (const candidate of [first, firstCached]) {
        await assert.rejects(() => Promise.resolve(Reflect.apply(db.patients.add, db.patients, [candidate])), /lookup|sola lettura/iu);
        await assert.rejects(() => Promise.resolve(Reflect.apply(db.patients.put, db.patients, [candidate])), /lookup|sola lettura/iu);
        await assert.rejects(() => Promise.resolve(Reflect.apply(db.patients.bulkPut, db.patients, [[candidate]])), /lookup|sola lettura/iu);
        await assert.rejects(() => Promise.resolve(Reflect.apply(db.patients.update, db.patients, [candidate.id, { ...candidate, version: 1 }])), /lookup|sola lettura/iu);
        await assert.rejects(() => Promise.resolve(Reflect.apply(db.patients.prepareWritePayload, db.patients, [{ ...candidate }, true])), /lookup|sola lettura/iu);
    }
    assert.equal(writeFetches, 0);

    const checkCompileTimeRejection = (row: PatientLookupRow) => {
        // @ts-expect-error -- lookup rows cannot be added as patients
        void db.patients.add(row);
        // @ts-expect-error -- lookup rows cannot be put as patients
        void db.patients.put(row);
        // @ts-expect-error -- lookup rows cannot be updated directly
        void db.patients.update(row.id, row);
    };
    void checkCompileTimeRejection;
});

test('Cmd-K distinguishes homonyms by tax code, excludes archived and deleted, and keeps privacy mode masking', async () => {
    const { Kree8CommandCenter, matchCommandCenterPatients } = await import('@/components/kree8/kree8-command-center');
    const sample: PatientLookupRow[] = [
        { id: 'hom-1', firstName: 'Alex', lastName: 'Zero', taxCode: 'SYNTH00000000001', isArchived: false, deletedAt: null },
        { id: 'hom-2', firstName: 'Alex', lastName: 'Zero', taxCode: 'SYNTH00000000002', isArchived: false, deletedAt: null },
        { id: 'arch-1', firstName: 'Alex', lastName: 'Zero', taxCode: 'SYNTH00000000003', isArchived: true, deletedAt: null },
        { id: 'del-1', firstName: 'Alex', lastName: 'Zero', taxCode: 'SYNTH00000000004', isArchived: false, deletedAt: new Date('2026-12-01T00:00:00Z') },
    ];

    const byName = matchCommandCenterPatients(sample, ['alex', 'zero'], false);
    assert.deepEqual(byName.map(item => [item.patientId, item.hint]), [
        ['hom-1', 'SYNTH00000000001'],
        ['hom-2', 'SYNTH00000000002'],
    ]);

    const byTaxCode = matchCommandCenterPatients(sample, ['synth00000000002'], false);
    assert.deepEqual(byTaxCode.map(item => item.patientId), ['hom-2']);

    const privateMatches = matchCommandCenterPatients(sample, ['alex'], true);
    assert.deepEqual(privateMatches.map(item => [item.patientId, item.hint, item.privateLabel]), [
        ['hom-1', 'Scheda paziente', true],
        ['hom-2', 'Scheda paziente', true],
    ]);

    privacyState.isPrivacyMode = true;
    liveQueryState.data = sample;
    liveQueryState.loading = false;
    liveQueryState.error = null;
    const html = renderToStaticMarkup(createElement(Kree8CommandCenter, {
        mode: 'commands',
        onClose: () => {},
        onShowHelp: () => {},
    }));
    assert.equal(html.includes('SYNTH00000000001'), false);
    assert.equal(html.includes('SYNTH00000000002'), false);
    privacyState.isPrivacyMode = false;
});

test('Cmd-K reports searching while waiting and never flashes the empty state prematurely', async () => {
    const { commandCenterStatusMessage } = await import('@/components/kree8/kree8-command-center');
    const firstFrame = commandCenterStatusMessage({
        loadPatients: true,
        loading: false,
        loaded: false,
        hasError: false,
        matchCount: 0,
    });
    assert.deepEqual(firstFrame, { role: 'status', text: 'Ricerca in corso…' });

    const inFlight = commandCenterStatusMessage({
        loadPatients: true,
        loading: true,
        loaded: false,
        hasError: false,
        matchCount: 0,
    });
    assert.deepEqual(inFlight, { role: 'status', text: 'Ricerca in corso…' });

    const failed = commandCenterStatusMessage({
        loadPatients: true,
        loading: false,
        loaded: false,
        hasError: true,
        matchCount: 0,
    });
    assert.deepEqual(failed, { role: 'alert', text: 'Elenco pazienti non disponibile.' });

    const doneEmpty = commandCenterStatusMessage({
        loadPatients: true,
        loading: false,
        loaded: true,
        hasError: false,
        matchCount: 0,
    });
    assert.deepEqual(doneEmpty, { text: 'Nessun comando o paziente corrispondente.' });

    const doneMatched = commandCenterStatusMessage({
        loadPatients: true,
        loading: false,
        loaded: true,
        hasError: false,
        matchCount: 1,
    });
    assert.equal(doneMatched, null);
});

test('dossier matching stays on full patient reads', () => {
    const source = readFileSync('lib/document-dossier-ports.ts', 'utf8');
    assert.match(source, /db\.patients\.toArray\(/u);
    assert.doesNotMatch(source, /listPatientLookup/u);
});
