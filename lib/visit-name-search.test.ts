import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { registerHooks } from 'node:module';
import { createElement, useState } from 'react';
import type { ListedPatient } from './agent-incoming';
import type { AgentPatientIdentity, NewAgentPatientReview } from './agent-visit-review';
import type { TerritorialPackPreset } from './territorial-pack-contract';
import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import { createSissPatientContextHandoff } from './siss-patient-context';
import { handlers, syntheticDocument, type SyntheticNode } from './test-fixtures/minimal-dom.ts';

registerHooks({ load: (url, context, next) => {
    const source = url.endsWith('.module.css') ? ''
        : /\/next\/link\.js$/u.test(url) ? 'exports.__esModule = true; exports.default = ({ children }) => children;' : undefined;
    return source === undefined ? next(url, context) : { format: 'commonjs', shortCircuit: true, source };
} });

const windows: string[] = [], copied: string[] = [], requests: { path: string; body: unknown }[] = [];
const { container } = syntheticDocument({ open: (url: string) => { windows.push(url); return null; } });
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'synthetic', clipboard: { writeText: async (text: string) => { copied.push(text); } } } });
let preset: TerritorialPackPreset = 'core+it+lom', revision = 1;
mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ path: String(input), body: init?.body });
    return Response.json({ schemaVersion: 'mediflow.territorial-packs.v1', revision, preset, status: 'ready' });
});

const { NewPatient } = await import('../app/da-decidere/new-patient');
const { refreshTerritorialPacks } = await import('./territorial-pack-client');
const { createRoot } = await import('react-dom/client');
const root = createRoot(container as unknown as HTMLElement);

const code = demoIdentifier(7), otherCode = demoIdentifier(11);
const dictation = [{ document: null, text: 'Tosse da tre giorni.' }];
const nameless = { taxCode: code, firstName: '', lastName: '' };
type Shown = { visit?: string; blocked?: boolean; identity?: AgentPatientIdentity; review?: Partial<NewAgentPatientReview>; patients?: ListedPatient[]; disabled?: boolean };
function Editor({ visit = 'una', identity: initial = nameless, review, patients = [], blocked = false, disabled = false }: Shown) {
    const [identity, setIdentity] = useState(initial);
    return createElement(NewPatient, { id: visit, patients, identity, blocked, disabled, onChange: setIdentity, documentLabel: (name: string) => name,
        review: { proposed: nameless, ambulatoryId: 'sede', birthDate: null, physicianTaxCode: undefined, pdfIdentities: [], sources: dictation, ...review } });
}
const settled = () => new Promise(resolve => setTimeout(resolve, 20));
const show = async (shown: Shown = {}) => { root.render(createElement(Editor, { key: shown.visit ?? 'una', ...shown })); await settled(); };
const fresh = async (shown: Shown = {}) => { root.render(null); await settled(); await show(shown); };

const labels = () => container.all().filter(node => node.nodeName === 'LABEL');
const input = (label: string) => labels().find(node => node.textContent === label)?.all().find(node => node.nodeName === 'INPUT') ?? assert.fail(label);
const write = async (label: string, value: string) => { handlers(input(label)).onChange!({ target: { value } }); await settled(); };
const choose = async (label: string) => { handlers(input(label)).onChange!({ target: { checked: true } }); await settled(); };
const button = (label: string): SyntheticNode | undefined => container.all().find(node => node.nodeName === 'BUTTON' && node.textContent === label);
const confirm = async () => { handlers(button(CONFIRM) ?? assert.fail(CONFIRM)).onClick!({}); await settled(); };
const says = (text: string) => container.textContent.includes(text);
const choices = () => labels().filter(node => node.all().some(child => String(handlers(child).type) === 'radio'))
    .map(node => [node.textContent, handlers(node.all().find(child => child.nodeName === 'INPUT')!).checked]);

const QUESTION = 'Vuoi cercare nome e cognome fuori da MediFlow?', CONFIRM = 'Confermo: mostra come cercare', MANUAL = 'No, lo scrivo io';
const FSE = 'Fascicolo Sanitario (FSE)', SGDT = 'SGDT Territorio', BY_HAND = 'Chiedi nome e cognome al paziente o leggili su un suo documento.';
const unanswered = [[MANUAL, true], [FSE, false], [SGDT, false]];
const chart = (fields: Partial<ListedPatient>): ListedPatient => ({ id: 'simile', firstName: 'Xdemo', lastName: 'Zcase', taxCode: '', version: 1, ...fields });

test.before(async () => { await refreshTerritorialPacks(); });
test.beforeEach(async () => { for (const list of [windows, copied, requests]) list.length = 0; await fresh(); });
test.afterEach(() => { assert.deepEqual([windows, copied, requests], [[], [], []]); });
test.after(() => { root.unmount(); mock.restoreAll(); });

test('con il codice e senza nome chiede se cercare fuori, solo in FSE o SGDT, e lascia scrivere a mano', async () => {
    assert.ok(says(QUESTION));
    assert.deepEqual(choices(), unanswered);
    assert.doesNotMatch(container.textContent, /NICCE|anagrafe/iu);
    assert.equal(button(CONFIRM), undefined);
    await write('Nome', 'Xdemo');
    assert.ok(says(QUESTION));
    await write('Cognome', 'Zcase');
    assert.deepEqual([says(QUESTION), says('Il nome corrisponde al codice')], [false, true]);
});

test('i passaggi compaiono solo dopo scelta e conferma, per quel portale, e non ripetono il codice', async () => {
    for (const portal of [SGDT, FSE]) {
        await choose(portal);
        assert.ok(says('solo questo codice fiscale, solo nome e cognome per questa scheda.'));
        assert.equal(says('con il tuo accesso'), false);
        await confirm();
        assert.ok(says(`Apri ${portal} con il tuo accesso`));
        assert.ok(says('MediFlow apre il portale solo da una scheda già creata.'));
        assert.equal(button(CONFIRM), undefined);
        assert.equal(says(code), false);
    }
    await choose(MANUAL);
    assert.deepEqual([choices(), button(CONFIRM), says('con il tuo accesso')], [unanswered, undefined, false]);
});

test('cambiare codice e tornare al primo, o scrivere e cancellare il nome, richiede una nuova conferma', async () => {
    const change: (() => Promise<void>)[] = [
        async () => { await write('Codice fiscale', otherCode); assert.deepEqual(choices(), unanswered); await write('Codice fiscale', code); },
        async () => { await write('Nome', 'Xdemo'); await write('Cognome', 'Zcase'); await write('Cognome', ''); },
        async () => { await show({ visit: 'altra' }); assert.deepEqual(choices(), unanswered); await show(); },
    ];
    for (const act of change) {
        await choose(FSE);
        await confirm();
        await act();
        assert.deepEqual([choices(), says('con il tuo accesso')], [unanswered, false]);
    }
});

test('una lettura arrivata dopo annulla la conferma, la stessa lettura ripetuta no', async () => {
    await choose(SGDT);
    await confirm();
    await show({ review: { sources: structuredClone(dictation) } });
    assert.ok(says(`Apri ${SGDT} con il tuo accesso`));
    await show({ review: { sources: [...dictation, { document: 'referto.pdf', text: 'Radiografia del torace.' }] } });
    assert.deepEqual([choices(), says('con il tuo accesso')], [unanswered, false]);
    await choose(SGDT);
    await confirm();
    await show({ review: { sources: [...dictation, { document: 'referto.pdf', text: 'Paziente Xdemo Zcase.' }] } });
    assert.deepEqual([says(QUESTION), says('con il tuo accesso'), Boolean(button('Zcase Xdemo'))], [false, false, true]);
});

test('se il codice non è affidabile o una scheda può essere la sua, non propone di uscire', async () => {
    const wrong = code.slice(0, -1) + (code.endsWith('A') ? 'B' : 'A');
    const cases: [string, Shown, boolean][] = [
        ['carattere finale errato', { identity: { ...nameless, taxCode: wrong } }, false],
        ['codice del medico', { review: { physicianTaxCode: code } }, false],
        ['PDF di un’altra persona', { review: { pdfIdentities: [{ name: 'referto.pdf', codes: [otherCode] }] } }, false],
        ['nascita diversa nei PDF', { review: { birthDate: '1950-03-03' } }, false],
        ['codice già in una scheda', { patients: [chart({ taxCode: code })] }, false],
        ['visita bloccata per un altro motivo', { blocked: true }, false],
        ['scheda simile da controllare', { patients: [chart({})] }, false],
        ['scheda simile di un’altra persona', { patients: [chart({})], identity: { ...nameless, namesakes: ['simile:1'] } }, true],
    ];
    for (const [name, shown, asks] of cases) {
        await fresh(shown);
        assert.equal(says(QUESTION), asks, name);
        assert.equal(input('Nome').getAttribute('disabled'), null, name);
    }
});

test('mentre la visita si registra la scelta è spenta', async () => {
    await choose(FSE);
    await show({ disabled: true });
    assert.deepEqual([button(CONFIRM)?.getAttribute('disabled'), container.all().filter(node => node.nodeName === 'FIELDSET').map(node => node.getAttribute('disabled'))], ['', ['', '']]);
});

test('senza il pacchetto regionale indica solo il controllo a mano', async () => {
    preset = 'core+it';
    await refreshTerritorialPacks();
    await settled();
    requests.length = 0;
    assert.deepEqual([says(QUESTION), choices(), says(BY_HAND)], [false, [], true]);
});

test('il passaggio ai portali continua a rifiutare chi non ha una scheda', async () => {
    for (const action of ['fse.lookup', 'sgdt.lookup'] as const) {
        await assert.rejects(createSissPatientContextHandoff({ patientId: '', patientTaxCode: code, identifierType: 'cf', action }), { code: 'SISS_PATIENT_NOT_READY' });
    }
});

test('perdere e ritrovare il pacchetto regionale, o la sua lettura, richiede una nuova conferma', async () => {
    const read = async (next: TerritorialPackPreset | 'illeggibile') => {
        preset = next as TerritorialPackPreset;
        await refreshTerritorialPacks();
        await settled();
    };
    for (const lost of ['core+it', 'illeggibile'] as const) {
        await read('core+it+lom');
        await choose(FSE);
        await confirm();
        assert.ok(says('con il tuo accesso'));
        await read(lost);
        assert.deepEqual([says(QUESTION), says('con il tuo accesso'), says(BY_HAND)], [false, false, true], lost);
        await read('core+it+lom');
        assert.deepEqual([choices(), button(CONFIRM), says('con il tuo accesso')], [unanswered, undefined, false], lost);
    }
    requests.length = 0;
});

test('una rilettura con lo stesso assetto conserva la conferma, una nuova revisione la annulla', async () => {
    preset = 'core+it+lom';
    await refreshTerritorialPacks();
    await fresh();
    await choose(FSE);
    await confirm();
    await refreshTerritorialPacks();
    await settled();
    assert.ok(says('con il tuo accesso'));
    revision += 2;
    await refreshTerritorialPacks();
    await settled();
    assert.deepEqual([choices(), says('con il tuo accesso')], [unanswered, false]);
    requests.length = 0;
});
