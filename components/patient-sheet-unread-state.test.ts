import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as react from 'react';
import { createElement, Fragment, type FunctionComponent, type ReactNode } from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import * as encryptedList from '../lib/encrypted-list';
import * as formatCount from '../lib/format-count';
import * as openLoops from '../lib/patient-open-loops';
import * as reviewQueue from '../lib/domain/documents/patient-review-queue-summary';
import * as sissProjection from '../lib/siss-prescriptive-context-projection';

type Read = { data?: unknown; error?: unknown; loading?: boolean };
type Element = { type: unknown; props: { children?: ReactNode; onClick?: () => void } };

const reactModules: Record<string, unknown> = { react, 'react/jsx-runtime': jsxRuntime };
const nothing = () => null;
const stub = (exports: Record<string, unknown> = {}) => new Proxy(exports, {
    get: (target, key) => Reflect.get(target, key) ?? (key === '__esModule' ? true : nothing),
});
const styles = new Proxy({}, { get: (_, key) => key === '__esModule' ? false : String(key) });
const passthrough = ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children);

function load(path: string, modules: Record<string, unknown>) {
    const output = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    }).outputText;
    const exports: { default?: () => ReactNode } = {};
    vm.runInNewContext(output, { exports, console, Date, Map, Set, Array, require: (name: string) => name.startsWith('react')
        ? reactModules[name] : name.endsWith('.css') ? styles : modules[name] ?? stub() });
    return exports.default!;
}

const shared = {
    '@/lib/encrypted-list': encryptedList, '@/lib/format-count': formatCount,
    '@/components/privacy-blur': { __esModule: true, default: passthrough },
    '@/components/ui/toast-provider': { useToast: () => ({ showToast: nothing }) },
};
const patient = { id: 'persona', firstName: 'Persona', lastName: 'Inventata', diagnoses: [], exemptions: [], documentInsights: [] };
const day = (days: number) => new Date(Date.now() - days * 86_400_000);
const stalledSeries = [90, 80, 70].map((days, index) => ({ id: `m${index}`, patientId: 'persona', codeSystem: 'LOINC', code: 'x', display: 'Misura inventata', observedAt: day(days) }));
const awaited = [{ id: 'r1', patientId: 'persona', prescribedAt: day(40), serviceName: 'Esame inventato', status: 'prescribed' }];

function sheet({ record = patient, services = {}, observations = {}, attachments = {} }: { record?: object; services?: Read & { items?: unknown }; observations?: Read; attachments?: Read } = {}) {
    const refreshed: string[] = [];
    const sections: Record<string, Read> = {
        patient: { data: record }, diary: { data: { entries: [], readAt: new Date() } }, checkups: { data: [] },
        attachments: { data: { records: [], readAt: new Date() }, ...attachments },
        observations: { data: { records: [], readAt: new Date() }, ...observations },
    };
    const sources = ['patient', 'diary', 'checkups', 'attachments', 'observations'];
    let index = 0;
    let nav: { href: string; meta?: string }[] = [];
    let headerExemptions: unknown;
    let proposals = 0;
    const buttons: Element['props'][] = [];
    const register = { data: [], items: [], error: null, loading: false, refresh: () => { refreshed.push('services'); }, ...services };
    const ServiceProposals = () => { proposals++; return null; };
    const Page = load('../app/patients/[id]/modules/page.tsx', {
        ...shared,
        'next/navigation': { useParams: () => ({ id: 'persona' }), useSearchParams: () => new URLSearchParams() },
        'next/dynamic': { __esModule: true, default: (source: unknown) => String(source).includes('service-package-proposals') ? ServiceProposals : nothing },
        '@/lib/siss-catalog': { SISS_ACTION_LIST: [], getSissActionDescriptor: () => ({}) },
        '@/components/kree8/section-opened': { MountOnSectionOpen: passthrough },
        '@/lib/live-query': {
            useLiveQuery: nothing,
            useLiveQueryState: () => {
                const name = sources[index++ % sources.length]!;
                return { error: null, loading: false, refresh: () => { refreshed.push(name); }, ...sections[name] };
            },
        },
        '@/lib/hooks/use-patient-registers': {
            useServiceRegister: () => register,
            useProstheticRegister: () => ({ data: [], error: null }),
            useTherapyRegister: () => ({ data: { records: [], readAt: new Date() }, error: null, loading: false }),
        },
        '@/lib/hooks/effects/use-entry-draft-on-open': { useEntryDraftOnOpen: () => [false, nothing] },
        '@/components/privacy-provider': { usePrivacy: () => ({ isPrivacyMode: false }) },
        '@/lib/territorial-pack-client': { useTerritorialPacks: () => ({ lombardy: true }) },
        '@/hooks/use-siss-handoff': { useSissHandoff: () => ({ activeAction: null }) },
        '@/components/service-prescription-manager': { __esModule: true, default: ({ before }: { before?: ReactNode }) => before, useReportFeedback: () => ({ feedback: {}, active: false, content: null }) },
        '@/components/ui/button': { Button: (props: Element['props']) => { buttons.push(props); return createElement('button', null, props.children); } },
        '@/components/attention-group': { AttentionGroup: ({ group }: { group: openLoops.OpenLoopGroup }) => createElement('p', null, group.loops[0]!.label) },
        '@/lib/patient-therapy-changes': { projectVisitReference: () => ({ latest: null, undated: false }) },
        '@/lib/patient-open-loops': openLoops,
        '@/lib/domain/documents/patient-review-queue-summary': reviewQueue,
        '@/lib/patient-followup-projection': { projectFollowupSuggestions: () => [] },
        '@/lib/followup-read-state': { projectFollowupReadState: () => ({}) },
        '@/lib/patient-module-rail-mapping': { buildPatientModuleRailGroups: (items: typeof nav) => { nav = items; return []; }, filterTerritorialRailGroups: () => [] },
        '@/components/kree8/kree8-workspace-shell': { Kree8WorkspaceShell: ({ children, patientDetails }: { children?: ReactNode; patientDetails: { exemptions?: unknown } }) => {
            headerExemptions = patientDetails.exemptions;
            return createElement(Fragment, null, children);
        } },
    });
    const html = renderToStaticMarkup(createElement(Page));
    const attention = html.slice(html.indexOf('<section id="attenzione"'), html.indexOf('</section>', html.indexOf('<section id="attenzione"')));
    const meta = (href: string) => nav.find(item => item.href === href)!.meta;
    return { attention, meta, buttons, refreshed, headerExemptions, proposals };
}

const ABSENT = /Nessuna decisione o attesa aperta/u;
const COUNT = /\d+ element[oi]/u;

test('Da rivedere nega le attese e conta zero solo quando ogni fonte è letta', () => {
    const view = sheet();
    assert.match(view.attention, ABSENT);
    assert.match(view.attention, /0 elementi/u);
    assert.equal(view.meta('#attenzione'), '0 elementi');
    assert.doesNotMatch(view.attention, /Lettura in corso|Elenco incompleto/u);
});

for (const [name, options] of [
    ['prestazioni', { services: { data: undefined, loading: true } }],
    ['voci delle prestazioni', { services: { items: undefined, loading: true } }],
    ['misure', { observations: { data: undefined, loading: true } }],
    ['allegati', { attachments: { data: undefined, loading: true } }],
] as const) test(`Da rivedere in attesa di ${name} non dice zero`, () => {
    const view = sheet(options);
    assert.doesNotMatch(view.attention, ABSENT);
    assert.doesNotMatch(view.attention, COUNT);
    assert.equal(view.meta('#attenzione'), undefined);
    assert.match(view.attention, /Lettura in corso…/u);
    assert.match(view.attention, /data-has-attention="false"/u);
});

const failure = new Error('lettura sintetica');
for (const [message, options, retried] of [
    ['prestazioni non lette', { services: { data: undefined, error: failure } }, []],
    ['prestazioni non lette', { services: { error: failure } }, []],
    ['parametri non letti', { observations: { data: undefined, error: failure } }, ['observations']],
    ['documenti non letti', { attachments: { data: undefined, error: failure } }, ['attachments']],
    ['sintesi documentali non leggibili', { record: { ...patient, documentInsights: 'ENC:x:y' } }, []],
    ['parametri non letti, documenti non letti', { observations: { data: undefined, error: failure }, attachments: { data: undefined, error: failure } }, ['observations', 'attachments']],
] as const) test(`Da rivedere dichiara l’elenco incompleto: ${message}, riletture ${retried.length}`, () => {
    const view = sheet(options);
    assert.doesNotMatch(view.attention, ABSENT);
    assert.doesNotMatch(view.attention, COUNT);
    assert.equal(view.meta('#attenzione'), undefined);
    assert.ok(view.attention.includes(`Elenco incompleto: ${message}.`));
    assert.match(view.attention, /data-has-attention="true"/u);
    view.buttons.forEach(button => button.onClick!());
    assert.deepEqual(view.refreshed, retried);
});

test('una fonte non letta non nasconde le voci già lette', () => {
    const view = sheet({ services: { data: undefined, error: failure }, observations: { data: { records: stalledSeries, readAt: new Date() } } });
    assert.match(view.attention, /Misura inventata/u);
    assert.match(view.attention, /Elenco incompleto: prestazioni non lette\./u);
});

test('senza le misure un esame non viene dichiarato in attesa di risultato', () => {
    assert.match(sheet({ services: { data: awaited } }).attention, /Esame inventato/u);
    const view = sheet({ services: { data: awaited }, observations: { data: undefined, error: failure } });
    assert.doesNotMatch(view.attention, /Esame inventato/u);
});

test('intestazione, proposte e Timeline non trattano come assente un elenco non decifrato', () => {
    const empty = sheet();
    assert.deepEqual([empty.headerExemptions, empty.proposals, empty.meta('#timeline')], [[], 1, '0 eventi']);
    const unread = sheet({ record: { ...patient, exemptions: 'ENC:x:y', documentInsights: 'ENC:x:y' } });
    assert.deepEqual([unread.headerExemptions, unread.proposals, unread.meta('#timeline')], [null, 0, undefined]);
    assert.equal(sheet({ record: { ...patient, diagnoses: 'ENC:x:y' } }).proposals, 0);
});

test('la navigazione omette i conteggi di diagnosi ed esenzioni non decifrate', () => {
    const unread = sheet({ record: { ...patient, diagnoses: 'ENC:x:y', exemptions: 'ENC:x:y' } });
    assert.deepEqual([unread.meta('#clinica'), unread.meta('#amministrazione')], [undefined, undefined]);
    for (const record of [patient, { ...patient, diagnoses: undefined, exemptions: null }]) {
        const empty = sheet({ record });
        assert.deepEqual([empty.meta('#clinica'), empty.meta('#amministrazione')], ['0 diagnosi', '0 esenzioni']);
    }
});

function sissPanel(record: object) {
    const reads = [[], [], record];
    const Panel: FunctionComponent<Record<string, unknown>> = load('./siss-patient-context-panel.tsx', {
        ...shared,
        '@/lib/live-query': { useLiveQuery: nothing, useLiveQueryState: () => ({ data: reads.shift(), error: null, loading: false }) },
        '@/hooks/use-siss-handoff': { useSissHandoff: () => ({ activeAction: null }) },
        '@/lib/siss-patient-context-shared': { normalizeSissPatientTaxCode: () => null },
        '@/lib/siss-catalog': { SISS_ACTION_LIST: [], SISS_GROUP_LABELS: {}, getSissActionDescriptor: () => ({ action: 'menu.open', label: 'Menu' }) },
        '@/lib/siss-urls': { SISS_SECONDARY_PORTALS: [] },
        '@/lib/siss-prescriptive-context-projection': sissProjection,
    });
    return renderToStaticMarkup(createElement(Panel, { patientId: 'persona', fseReadiness: { loading: false, error: null, validation: null } }));
}

test('SISS distingue esenzioni e diagnosi non leggibili da quelle assenti', () => {
    const unread = sissPanel({ ...patient, diagnoses: 'ENC:x:y', exemptions: 'ENC:x:y' });
    assert.match(unread, /Esenzioni non leggibili\./u);
    assert.match(unread, /Diagnosi non leggibili\./u);
    assert.doesNotMatch(unread, /Nessuna esenzione|Nessuna diagnosi/u);
    for (const record of [patient, { ...patient, diagnoses: undefined, exemptions: null }]) {
        const empty = sissPanel(record);
        assert.match(empty, /Nessuna esenzione registrata\./u);
        assert.match(empty, /Nessuna diagnosi registrata\./u);
        assert.doesNotMatch(empty, /non leggibili/u);
    }
});
