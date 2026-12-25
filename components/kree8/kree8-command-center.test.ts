import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { generateMasterKey } from '@/lib/security/security';
import type { PatientLookupRow } from '@/lib/db';
import { patientDisplayName } from '@/lib/patient-identity';
import { shouldReactToChange } from '@/lib/live-query-scope';
import * as tooltip from '@/lib/ui/tooltip';
import { element, find, flatten, text, type TestNode } from '../settings/settings-presentation.test-support.ts';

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

test('Cmd-K rejects 401/403 lookup, hides stale patients on refresh error while keeping commands, and subscribes to patient tables', async t => {
    const cookieStore = new EventTarget();
    const browser = Object.assign(new EventTarget(), { cookieStore });
    Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: { cookie: 'ambulatory_id=unit-a' }, configurable: true });
    const { db } = await import('@/lib/db');
    const { checkAuthHealthRequest } = await import('@/lib/security/client-auth-api');
    t.after(() => {
        db.setKey(null);
        Reflect.deleteProperty(globalThis, 'document');
        Reflect.deleteProperty(globalThis, 'window');
    });

    let lookupStatus = 401;
    t.mock.method(globalThis, 'fetch', (url: string) => {
        if (url === '/api/auth/check') {
            return Response.json({ status: 'ok', archiveGeneration: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, { headers: { ETag: '"session-cmdk-auth"' } });
        }
        return new Response(JSON.stringify({ error: 'Denied' }), { status: lookupStatus });
    });

    db.setKey(await generateMasterKey());
    await checkAuthHealthRequest();

    const sample: PatientLookupRow[] = [
        { id: 'stale-1', firstName: 'Alex', lastName: 'Zero', taxCode: 'SYNTH00000000011', isArchived: false, deletedAt: null },
    ];
    let captured: { querier: () => Promise<readonly PatientLookupRow[] | null>; tables: readonly string[] | undefined } | undefined;
    const queryState: { data: readonly PatientLookupRow[] | null; error: unknown; loading: boolean } = { data: sample, error: null, loading: false };
    const clicked: string[] = [];
    const compiled = ts.transpileModule(readFileSync('components/kree8/kree8-command-center.tsx', 'utf8'), {
        fileName: 'components/kree8/kree8-command-center.tsx',
        compilerOptions: { esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const isTestNode = (node: unknown): node is TestNode => Boolean(node && typeof node === 'object' && 'type' in node && 'props' in node);
    const mount = (query: string) => {
        const states = new Map<number, unknown>([[0, query], [1, undefined]]);
        const refs: Array<{ current: unknown }> = [];
        let stateCursor = 0, refCursor = 0;
        const exportsObj: { Kree8CommandCenter?: (props: Record<string, unknown>) => unknown } = {};
        const mod = { exports: exportsObj };
        const req = (id: string): unknown => {
            if (id === 'react') return {
                useState: (init: unknown) => { const i = stateCursor++; if (!states.has(i)) states.set(i, init); return [states.get(i), (v: unknown) => states.set(i, v)]; },
                useMemo: (fn: () => unknown) => fn(),
                useLayoutEffect: () => {},
                useRef: (init: unknown) => { const i = refCursor++; if (!refs[i]) refs[i] = { current: init }; return refs[i]; },
            };
            if (id === 'react/jsx-runtime') return { jsx: element, jsxs: element, Fragment: Symbol.for('f') };
            if (id === 'next/link') return { __esModule: true, default: (props: Record<string, unknown>) => element('a', props) };
            if (id === 'next/navigation') return { useRouter: () => ({ prefetch() {}, push() {} }) };
            if (id === 'lucide-react') return new Proxy({}, { get: () => () => element('svg', {}) });
            if (id.endsWith('.module.css')) return { __esModule: true, default: {} };
            if (id === '@/lib/db') return { db };
            if (id === '@/lib/siss-catalog') return { SISS_ACTION_LIST: [] };
            if (id === '@/lib/patient-identity') return { patientDisplayName };
            if (id === '@/lib/territorial-pack-client') return { useTerritorialPacks: () => ({ lombardy: false }) };
            if (id === '@/hooks/use-siss-handoff') return { useSissHandoff: () => ({ launch: async () => {} }) };
            if (id === '@/components/privacy-provider') return { usePrivacy: () => privacyState, usePrivacyOptional: () => privacyState };
            if (id === '@/components/privacy-blur') return { __esModule: true, default: 'span' };
            if (id === '@/lib/patient-opening') return { beginPatientOpening: () => {} };
            if (id === '@/lib/ui/tooltip') return tooltip;
            if (id === '@/lib/live-query') return {
                useLiveQueryState: (querier: () => Promise<readonly PatientLookupRow[] | null>, _deps: unknown, _def: unknown, tables?: readonly string[]) => {
                    captured = { querier, tables };
                    return queryState;
                },
            };
            throw new Error(`Unexpected import: ${id}`);
        };
        runInNewContext(compiled, { module: mod, exports: mod.exports, require: req, CSS: { escape: (v: string) => v } });
        const expand = (node: unknown): unknown => {
            if (Array.isArray(node)) return node.map(expand);
            if (!isTestNode(node)) return node;
            return typeof node.type === 'function' ? expand(node.type(node.props)) : { ...node, props: { ...node.props, children: expand(node.props.children) } };
        };
        return {
            refs,
            render: () => { stateCursor = 0; refCursor = 0; return expand(mod.exports.Kree8CommandCenter!({ mode: 'commands', onClose: () => {}, onShowHelp: () => {} })); },
        };
    };

    const first = mount('alex');
    const okTree = first.render();
    assert.ok(captured);
    assert.deepEqual(Array.from(captured.tables ?? []), ['patients', 'patients_to_ambulatories']);
    assert.equal(shouldReactToChange(captured.tables, 'patients'), true);
    assert.equal(shouldReactToChange(captured.tables, 'patients_to_ambulatories'), true);
    assert.equal(shouldReactToChange(captured.tables, 'entries'), false);
    assert.ok(flatten(okTree).some(node => node.props.id === 'kree8-command-patient-stale-1'));

    for (const code of [401, 403]) {
        lookupStatus = code;
        await assert.rejects(() => captured!.querier(), /Authenticated list unavailable/u);
    }

    queryState.error = new Error('refresh failed');
    const failed = mount('alex');
    failed.refs[0] = { current: { querySelector: (selector: string) => ({ click: () => clicked.push(selector) }) } };
    const failedTree = failed.render();
    assert.equal(flatten(failedTree).some(node => node.props.id === 'kree8-command-patient-stale-1'), false);
    const alert = find(failedTree, node => node.props.role === 'alert');
    assert.equal(text(alert), 'Elenco pazienti non disponibile.');
    const input = find(failedTree, node => node.type === 'input');
    assert.equal(input.props['aria-activedescendant'], undefined);
    assert.equal(typeof input.props.onKeyDown, 'function');
    if (typeof input.props.onKeyDown === 'function') input.props.onKeyDown({ key: 'Enter', preventDefault: () => {} });
    assert.equal(clicked.length, 0);

    const commandsOnly = mount('impost');
    commandsOnly.refs[0] = { current: { querySelector: (selector: string) => ({ click: () => clicked.push(selector) }) } };
    const commandsTree = commandsOnly.render();
    assert.ok(flatten(commandsTree).some(node => node.props.id === 'kree8-command-settings'));
    assert.equal(flatten(commandsTree).some(node => String(node.props.id ?? '').startsWith('kree8-command-patient-')), false);
    const commandInput = find(commandsTree, node => node.type === 'input');
    assert.equal(typeof commandInput.props.onKeyDown, 'function');
    if (typeof commandInput.props.onKeyDown === 'function') commandInput.props.onKeyDown({ key: 'Enter', preventDefault: () => {} });
    assert.deepEqual(clicked, ['#kree8-command-settings']);
});
