import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { clinicalProjection, draftReceipt, proposalReceipt, returnProposal, startReceipt, type ClinicalProjection } from '../../packages/aip/src/desktop-chat-channel';
import { unavailable } from '../../packages/mcp/src/desktop-chat-server';
import { assembleDesktopCard, readDesktopCard } from '../../plugins/mediflow-desktop/src/card-resource.mjs';
import { buildProposal, CARD_PROTOCOL, defaultRouting, describeDay as cardDay, describeFact as cardFact, mount, parseResult, ROUTINGS, UNAVAILABLE } from '../../plugins/mediflow-desktop/src/card.mjs';
import { describeDay, describeFact } from './fact-label';

const source = (name: string) => readFileSync(new URL('../../plugins/mediflow-desktop/src/' + name, import.meta.url), 'utf8');
const alias = (seed: number) => seed.toString(16).padStart(32, '0');
const values: ClinicalProjection['facts'][number]['value'][] = [
    { kind: 'diagnosis', icd11: 'BA00', status: 'present' }, { kind: 'diagnosis', icd11: '5A11.0', status: 'uncertain' },
    { kind: 'therapy', atc: 'A10BA02', status: 'active', dose: 500, unit: 'mg' }, { kind: 'therapy', atc: 'C09AA05', status: 'stopped', dose: null, unit: null },
    { kind: 'checkup', status: 'planned' }, { kind: 'checkup', status: 'cancelled' },
    { kind: 'measurement', loinc: '8480-6', value: 125, unit: 'mm[Hg]' }, { kind: 'measurement', loinc: '8462-4', value: 80, unit: 'mm[Hg]' },
    { kind: 'measurement', loinc: '8867-4', value: 72, unit: '/min' }, { kind: 'measurement', loinc: '59408-5', value: 97, unit: '%' },
    { kind: 'measurement', loinc: '8310-5', value: 36.5, unit: 'Cel' }, { kind: 'measurement', loinc: '29463-7', value: 70.2, unit: 'kg' },
];
const released: ClinicalProjection = clinicalProjection.parse({ version: 1, operation: 'history', returnType: 'visit_note',
    patient: alias(1), source: alias(2), revision: alias(3), coverage: 'partial',
    facts: values.map((value, index) => ({ fact: alias(100 + index), dayOffset: 0 - index, value,
        reporters: index === 0 ? [{ role: 'caregiver', alias: alias(200) }, { role: 'clinician', alias: alias(201) }] : [] })) });
const result = (value: unknown) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] });

test('the card ships one inline style and one inline script behind a hash-only policy with no external resource', () => {
    const html = readDesktopCard();
    const policy = html.match(/<head><meta http-equiv="Content-Security-Policy" content="([^"]+)">/u)?.[1];
    assert.ok(policy);
    const script = html.match(/<script type="module">([\s\S]*)<\/script>/u)?.[1], style = html.match(/<style>([\s\S]*)<\/style>/u)?.[1];
    assert.ok(script && style);
    const hash = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
    assert.equal(policy, `default-src 'none'; script-src ${hash(script)}; style-src ${hash(style)}; img-src 'none'; font-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`);
    assert.equal(script, source('card.mjs'));
    assert.equal(html.match(/<script/gu)!.length, 1);
    assert.equal(html.match(/<style/gu)!.length, 1);
    assert.doesNotMatch(html, /(?:https?:)?\/\/[a-z0-9]|url\(|@import|<(?:link|img|iframe|object|embed|form|base)\b|\son[a-z]+\s*=|javascript:|style=/iu);
    assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new Function|\bfetch\b|XMLHttpRequest|WebSocket|EventSource|sendBeacon|localStorage|sessionStorage|indexedDB|\.cookie|clipboard|\bimport\s*\(|update-model-context|ui\/message|open-link/u);
    assert.throws(() => assembleDesktopCard(source('card.html'), 'const text = "</script><script>";'));
    assert.throws(() => assembleDesktopCard('<head><style></style><script type="module"></script>', ''));
});

test('the card palette is the Lume register for day and graphite', () => {
    const tokens = JSON.parse(readFileSync(new URL('../../docs/design/lume/tokens/lume.tokens.json', import.meta.url), 'utf8')).register;
    const css = source('card.html');
    const declared = (block: string) => Object.fromEntries([...block.matchAll(/--lume-([a-z]+)-([a-z]+): (#[0-9a-f]{6});/gu)].map(([, group, name, value]) => [group + '.' + name, value]));
    const [day, graphite] = [css.slice(css.indexOf(':root {'), css.indexOf('[data-theme="grafite"]')), css.slice(css.indexOf('[data-theme="grafite"]'), css.indexOf('* {'))].map(declared);
    assert.ok(day && graphite);
    assert.equal(Object.keys(day).length, 8);
    assert.deepEqual(Object.keys(graphite), Object.keys(day));
    for (const [theme, colors] of [['giorno', day], ['grafite', graphite]] as const) {
        for (const [token, value] of Object.entries(colors)) {
            const [group, name] = token.split('.');
            assert.ok(group && name);
            assert.equal(value, tokens[theme][group][name].$value, `${theme} ${token}`);
        }
    }
    assert.deepEqual(css.match(/#[0-9a-f]{3,8}\b/giu)!.length, 16);
});

test('the card renders only the closed tool results of the desktop chat contract', () => {
    assert.equal(CARD_PROTOCOL, '2026-01-26');
    assert.equal(UNAVAILABLE, unavailable);
    const start = startReceipt.parse({ request: alias(9), status: 'awaiting_web_consent' });
    assert.deepEqual(parseResult(result(start)), { kind: 'code', request: alias(9) });
    assert.deepEqual(parseResult(result(released)), { kind: 'facts', projection: released });
    assert.deepEqual(parseResult(result(draftReceipt.parse({ draftRevision: 1, status: 'refined' }))), { kind: 'receipt', draftRevision: 1, status: 'refined', items: null });
    assert.deepEqual(parseResult(result(proposalReceipt.parse({ draftRevision: 2, status: 'deposited', items: 4 }))), { kind: 'receipt', draftRevision: 2, status: 'deposited', items: 4 });
    const markup = '<img src=x onerror=alert(1)>';
    assert.ok(released.facts[0] && released.facts[2]);
    for (const refused of [
        null, 'text', { ...result(start), isError: true }, { content: [...result(start).content, ...result(start).content] },
        result('not json'), result(markup), result({ ...start, note: markup }), result({ ...start, request: markup }), result({ status: 'continue_in_mediflow' }),
        result({ ...released, patient: markup }), result({ ...released, label: markup }), result({ ...released, version: 2 }),
        result({ ...released, facts: [{ ...released.facts[0], value: { ...released.facts[0].value, display: markup } }] }),
        result({ ...released, facts: [{ ...released.facts[0], value: { kind: 'diagnosis', icd11: markup, status: 'present' } }] }),
        result({ ...released, facts: [{ ...released.facts[0], reporters: [{ role: 'caregiver', alias: alias(1), name: markup }] }] }),
        result({ ...released, facts: [{ ...released.facts[2], value: { ...released.facts[2].value, unit: markup } }] }),
        result({ ...released, facts: Array(101).fill(released.facts[0]) }),
        result({ draftRevision: 1, status: 'refined', items: 1 }), result({ draftRevision: 0, status: 'deposited' }), result({ draftRevision: 1, status: markup }),
    ]) assert.deepEqual(parseResult(refused), { kind: 'unavailable' });
});

test('the card words every fact as the consent preview in the Web does', () => {
    for (const { value } of released.facts) assert.equal(cardFact(value), describeFact(value));
    for (const days of [-3650, -2, -1, 0, 1, 2, 365]) assert.equal(cardDay(days), describeDay(days));
    assert.ok(values[6] && values[10]);
    for (const render of [describeFact, cardFact]) {
        assert.match(render(values[6]), /125 mmHg$/u);
        assert.match(render(values[10]), /36,5 °C$/u);
        assert.match(render({ kind: 'therapy', status: 'active', atc: 'A10BA02', dose: 75, unit: 'ug' }), /75 microgrammi$/u);
        assert.match(render({ kind: 'therapy', status: 'active', atc: 'A10BA02', dose: 12, unit: '[iU]' }), /12 UI$/u);
    }
});

test('every routing offered by the card builds a return the release owner contract accepts', () => {
    assert.deepEqual(ROUTINGS.map(([id]) => id), ['history', 'findings', 'assessment', 'plan', 'tangent', 'third_party', 'interruption', 'phone_call']);
    for (const [routing] of ROUTINGS) {
        for (const action of ['refine', 'finish'] as const) {
            const built: unknown = buildProposal(released, released.facts.map(() => routing), 3, action);
            const proposal = returnProposal.parse(built);
            assert.deepEqual(proposal, built);
            assert.deepEqual(proposal.items.map(item => [item.fact, item.reporters]), released.facts.map(item => [item.fact, item.reporters]));
        }
    }
    const initial = buildProposal(released, released.facts.map(defaultRouting), 0, 'refine');
    assert.deepEqual(returnProposal.parse(initial).items.map(item => item.routing.disposition === 'patient_fact' && item.routing.section),
        ['assessment', 'assessment', 'plan', 'plan', 'plan', 'plan', 'findings', 'findings', 'findings', 'findings', 'findings', 'findings']);
});

class Node {
    textContent = '';
    className = '';
    value = '';
    children: Node[] = [];
    dataset: Record<string, string> = {};
    replaceChildren(...nodes: Node[]) { this.children = nodes; }
    append(...nodes: Node[]) { this.children.push(...nodes); }
    addEventListener() {}
    setAttribute() {}
    focus() {}
    get text(): string { return this.textContent + this.children.map(child => child.text).join(''); }
}

function card() {
    const listeners = new Map<string, (event: unknown) => void>(), timers = new Map<number, () => void>();
    const elements = { title: new Node(), status: new Node(), content: new Node() };
    let clock = 0;
    const host = { postMessage() {} };
    const view = {
        document: { getElementById: (id: keyof typeof elements) => elements[id], createElement: () => new Node(),
            documentElement: { scrollWidth: 0, scrollHeight: 0, dataset: {} }, addEventListener() {} },
        addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
        setTimeout: (run: () => void) => { timers.set(++clock, run); return clock; },
        clearTimeout: (id: number) => timers.delete(id),
    };
    mount(view, host);
    const notify = (method: string, params: unknown = {}) => listeners.get('message')!({ source: host, data: { jsonrpc: '2.0', method, params } });
    const pending = () => [...timers.keys()].filter(id => id !== 1);
    const expire = () => {
        const [id] = pending();
        assert.ok(id);
        const timer = timers.get(id);
        assert.ok(timer);
        timer();
    };
    return { elements, notify, pending, expire, hide: () => listeners.get('pagehide')!({}) };
}

const facts = (shown: ReturnType<typeof card>) => {
    const [item] = released.facts;
    assert.ok(item);
    return shown.elements.content.text.includes(cardFact(item.value));
};

test('the card shows the facts of a tool result that follows its tool input', () => {
    const shown = card();
    shown.notify('ui/notifications/tool-input', { arguments: { request: alias(9) } });
    shown.notify('ui/notifications/tool-result', result(released));
    assert.ok(facts(shown));
    assert.equal(shown.pending().length, 1);
});

test('anche una pagina senza fatti distingue copertura parziale e risultato vuoto', () => {
    for (const coverage of ['partial', 'complete']) {
        const shown = card();
        shown.notify('ui/notifications/tool-input', { arguments: { request: alias(9) } });
        shown.notify('ui/notifications/tool-result', result({ ...released, coverage, facts: [] }));
        const rendered = shown.elements.status.text + shown.elements.content.text;
        assert.match(rendered, /Nessun fatto/u);
        assert.equal(rendered.includes('Lettura parziale'), coverage === 'partial');
        assert.equal(rendered.includes('Apri MediFlow'), true);
        assert.doesNotMatch(rendered, /Deposita|Aggiorna bozza/u);
        assert.deepEqual(shown.pending(), []);
    }
});

test('the card discards a tool result that arrives after the tool was cancelled', () => {
    const shown = card();
    shown.notify('ui/notifications/tool-input', { arguments: { request: alias(9) } });
    shown.notify('ui/notifications/tool-cancelled');
    shown.notify('ui/notifications/tool-result', result(released));
    assert.ok(!facts(shown));
    assert.equal(shown.elements.title.textContent, 'Richiesta annullata');
    assert.deepEqual(shown.pending(), []);
    shown.notify('ui/notifications/tool-input', { arguments: { request: alias(9) } });
    shown.notify('ui/notifications/tool-result', result(released));
    assert.ok(facts(shown));
});

test('the card discards every tool input and result after the resource is torn down', () => {
    const shown = card();
    shown.notify('ui/notifications/tool-input', { arguments: { request: alias(9) } });
    shown.notify('ui/resource-teardown');
    shown.notify('ui/notifications/tool-result', result(released));
    shown.notify('ui/notifications/tool-input', { arguments: { request: alias(9) } });
    shown.notify('ui/notifications/tool-result', result(released));
    assert.ok(!facts(shown));
    assert.equal(shown.elements.title.textContent, 'Vista chiusa');
    assert.deepEqual(shown.pending(), []);
});

test('the card clears the rendered facts and the idle timer when the page is hidden', () => {
    const shown = card();
    shown.notify('ui/notifications/tool-input', { arguments: { request: alias(9) } });
    shown.notify('ui/notifications/tool-result', result(released));
    assert.ok(facts(shown));
    shown.hide();
    assert.ok(!facts(shown));
    assert.deepEqual(shown.elements.content.children, []);
    assert.equal(shown.elements.status.textContent, '');
    assert.deepEqual(shown.pending(), []);
});

test('una nuova richiesta toglie dalla vista i dati precedenti prima dell’arrivo della risposta', () => {
    const shown = card();
    const begin = (n: number) => shown.notify('ui/notifications/tool-input', { arguments: { request: alias(n) } });
    begin(1);
    shown.notify('ui/notifications/tool-result', result(released));
    assert.ok(facts(shown));
    begin(2);
    assert.ok(!facts(shown));
    assert.deepEqual(shown.pending(), []);
    shown.notify('ui/notifications/tool-result', result({ ...released, facts: [] }));
    assert.match(shown.elements.status.textContent, /Nessun fatto/);
    assert.ok(!shown.elements.content.text.includes('Deposita'));
});

test('dopo la chiusura un risultato in ritardo non può riaprire la vista', () => {
    const shown = card();
    shown.notify('ui/notifications/tool-input', { arguments: { request: alias(1) } });
    shown.notify('ui/notifications/tool-result', result(released));
    shown.hide();
    shown.notify('ui/notifications/tool-result', result(released));
    assert.ok(!facts(shown));
    assert.deepEqual(shown.pending(), []);
    const timed = card();
    timed.notify('ui/notifications/tool-input', { arguments: { request: alias(8) } });
    timed.notify('ui/notifications/tool-result', result(released));
    timed.expire();
    timed.notify('ui/notifications/tool-result', result(released));
    assert.ok(!facts(timed));
});

test('la vista non accetta due destinazioni dello stesso fatto o un codice mascherato da elenco', () => {
    const duplicate = { ...released, facts: [released.facts[0], released.facts[0]] };
    for (const input of [duplicate, { ...released, source: [alias(2)] }, { ...released, facts: [
        { ...released.facts[0], value: { kind: 'therapy', atc: 'A10BA02', status: 'active', dose: 10, unit: null } },
    ] }]) assert.deepEqual(parseResult(result(input)), { kind: 'unavailable' });
});

test('il codice e i dati spariscono alla scadenza anche se la chat rinvia lo stesso risultato', () => {
    const shown = card();
    const code = result(startReceipt.parse({ request: alias(9), status: 'awaiting_web_consent' }));
    shown.notify('ui/notifications/tool-result', code);
    assert.equal(shown.elements.title.text, 'Codice per MediFlow');
    assert.match(shown.elements.status.text, /Collega questa chat.*trascrizione/u);
    assert.equal(shown.pending().length, 1);
    shown.expire();
    shown.notify('ui/notifications/tool-result', code);
    assert.equal(shown.elements.title.text, 'Codice scaduto');
    assert.equal(shown.elements.content.children.length, 0);
});

test('la scheda non mostra quantità, unità o tipi incoerenti con i fatti condivisibili', () => {
    const [diagnosis, , treatment, , , , pressure, , , oxygen] = released.facts;
    assert.ok(diagnosis && treatment && pressure && oxygen);
    for (const entry of [
        { ...pressure.value, unit: 'kg' }, { ...oxygen.value, value: 101 },
        { ...pressure.value, loinc: ['8480-6'] }, { ...diagnosis.value, status: ['present'] },
        { ...treatment.value, dose: 0 }, { ...treatment.value, dose: 0.0001 },
    ]) {
        const projection: unknown = { ...released, facts: [{ ...diagnosis, value: entry }] };
        assert.deepEqual(parseResult(result(projection)), { kind: 'unavailable' });
        assert.equal(clinicalProjection.safeParse(projection).success, false);
    }
});

test('la chat e il Web rifiutano riferimenti doppi, dosi senza unità e fatti di un’altra sezione', () => {
    const therapy = released.facts[2];
    assert.ok(therapy);
    for (const projection of [
        { ...released, facts: [therapy, therapy] },
        { ...released, facts: [{ ...therapy, value: { ...therapy.value, unit: null } }] },
        { ...released, operation: 'diagnoses', facts: [therapy] },
    ]) {
        assert.equal(clinicalProjection.safeParse(projection).success, false);
        assert.deepEqual(parseResult(result(projection)), { kind: 'unavailable' });
    }
});
