import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { createElement } from 'react';
import type { DaDecidereView } from '../app/da-decidere/da-decidere';
import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import { handlers, type SyntheticNode } from './test-fixtures/minimal-dom.ts';
import { buttons, charts, close, container, database, deposit, entries, holdReading, host, incoming, lock, mount, outside, posts, press, releaseReading, settled, unlock } from './test-fixtures/visit-queue-host.ts';

const access: { isLocked: boolean; user: { id: string } | null; isPrivacyMode: boolean } = { isLocked: false, user: { id: host.operator }, isPrivacyMode: false };
Object.assign(globalThis, { syntheticAccess: access });
registerHooks({ load: (url, context, next) => {
    const source = url.endsWith('/components/security-provider.tsx') ? 'exports.useSecurity = () => globalThis.syntheticAccess;'
        : url.endsWith('/components/privacy-provider.tsx') ? 'exports.usePrivacy = () => globalThis.syntheticAccess;'
        : url.endsWith('/components/dossier-import-panel.tsx') ? 'exports.DossierFolderReview = () => null;'
        : url.endsWith('/app/da-decidere/day-session.tsx') ? 'exports.DaySession = () => null;' : undefined;
    return source === undefined ? next(url, context) : { format: 'commonjs', shortCircuit: true, source };
} });
const { DaDecidere } = await import('../app/da-decidere/da-decidere.tsx');
const { refreshTerritorialPacks } = await import('./territorial-pack-client.ts');

const show = async (view: DaDecidereView = 'visite') => { mount(createElement(DaDecidere, { view, patientId: null })); await settled(); };
const privacy = async (hidden: boolean) => { access.isPrivacyMode = hidden; await show(); };
const operator = async (id: string) => {
    lock();
    Object.assign(access, { isLocked: true, user: null });
    await show();
    Object.assign(access, { isLocked: false, user: { id } });
    await unlock(id);
    await show();
};
const doctor = host.operator;

const QUESTION = 'Vuoi cercare nome e cognome fuori da MediFlow?', CONFIRM = 'Confermo: mostra come cercare', STEPS = 'con il tuo accesso', CREATE = 'Crea scheda e applica la visita';
const FSE = 'Fascicolo Sanitario (FSE)', SGDT = 'SGDT Territorio', UNANSWERED = 'No, lo scrivo io';
const code = demoIdentifier(7), namesakeCode = demoIdentifier(11);
const dictated = (taxCode: string) => `Il suo codice fiscale è ${taxCode}. Tosse da tre giorni.`;

const region = (visitId: string) => container.all().find(node => node.getAttribute('aria-label') === 'Visita ' + visitId) ?? assert.fail('visita assente');
const inputs = (visitId: string, label: string) => region(visitId).all().filter(node => node.nodeName === 'LABEL' && node.textContent === label)
    .map(node => node.all().find(child => child.nodeName === 'INPUT') ?? assert.fail(label));
const input = (visitId: string, label: string) => inputs(visitId, label)[0] ?? assert.fail(label);
const choose = async (visitId: string, label: string) => { handlers(input(visitId, label)).onChange!({ target: { checked: true } }); await settled(); };
const write = async (visitId: string, label: string, value: string) => { handlers(input(visitId, label)).onChange!({ target: { value } }); await settled(); };
const says = (visitId: string, text: string) => region(visitId).textContent.includes(text);
const own = (visitId: string) => choose(visitId, 'È del paziente');
const confirm = async (visitId: string, portal = FSE) => { await choose(visitId, portal); await press(buttons(CONFIRM, region(visitId))[0]); assert.ok(says(visitId, STEPS)); };
const search = (visitId: string) => !says(visitId, QUESTION) ? 'nessuna domanda' : says(visitId, STEPS) ? 'confermata'
    : [FSE, SGDT].find(portal => handlers(input(visitId, portal)).checked) ?? UNANSWERED;
const searchNames = (node: SyntheticNode) => node.all().map(child => handlers(child).name).filter(name => String(name).endsWith('-ricerca'));

async function arrive(first: string): Promise<[string]>;
async function arrive(first: string, second: string): Promise<[string, string]>;
async function arrive(...codes: string[]) {
    const visits: string[] = [];
    for (const taxCode of codes) visits.push(await deposit(dictated(taxCode)));
    for (const visitId of visits) await own(visitId);
    return visits;
}

test.beforeEach(async () => {
    database.prepare('DELETE FROM agent_cassettes').run();
    host.answers.clear();
    Object.assign(host.packs, { revision: host.packs.revision! + 1, preset: 'core+it+lom' });
    await refreshTerritorialPacks();
    await incoming.refreshAgentIncoming();
    await show();
}, { timeout: 10_000 });
test.afterEach(() => { releaseReading(); assert.deepEqual(outside(), [[], [], []]); });
test.after(close);

test('la conferma resta nella visita in cui è data, anche con lo stesso codice o con un omonimo', { timeout: 10_000 }, async () => {
    const [first, second] = await arrive(code, namesakeCode), third = await deposit(dictated(code));
    await own(third);
    assert.deepEqual([first, second, third].map(search), [UNANSWERED, UNANSWERED, UNANSWERED]);
    await confirm(first);
    assert.deepEqual([first, second, third].map(search), ['confermata', UNANSWERED, UNANSWERED]);
    await confirm(third, SGDT);
    await choose(first, UNANSWERED);
    assert.deepEqual([first, second, third].map(search), [UNANSWERED, UNANSWERED, 'confermata']);
    const groups = [first, second, third].map(visitId => new Set(searchNames(region(visitId))));
    assert.deepEqual([groups.map(({ size }) => size), new Set(groups.flatMap(names => [...names])).size], [[1, 1, 1], 3]);
});

test('attribuire il codice a un’altra persona e poi di nuovo al paziente richiede una nuova conferma', { timeout: 10_000 }, async () => {
    const [first, second] = await arrive(code, namesakeCode);
    await confirm(first);
    await choose(first, 'È di un’altra persona');
    assert.deepEqual([search(first), search(second)], ['nessuna domanda', UNANSWERED]);
    await own(first);
    assert.deepEqual([search(first), search(second)], [UNANSWERED, UNANSWERED]);
});

test('la visita che ne sostituisce un’altra non eredita la conferma', { timeout: 10_000 }, async () => {
    const [first] = await arrive(code);
    await confirm(first);
    const correction = await deposit(dictated(code), first);
    await own(correction);
    assert.equal(container.all().some(node => node.getAttribute('aria-label') === 'Visita ' + first), false);
    assert.equal(search(correction), UNANSWERED);
});

test('dopo blocco e cambio di operatore nessuna conferma torna, nemmeno al primo', { timeout: 10_000 }, async () => {
    const [first, second] = await arrive(code, namesakeCode);
    await confirm(first);
    await operator('synthetic-other-doctor');
    assert.deepEqual([container.textContent.includes('Nessuna visita in attesa'), container.textContent.includes(STEPS)], [true, false]);
    await operator(doctor);
    for (const visitId of [first, second]) await own(visitId);
    assert.deepEqual([search(first), search(second)], [UNANSWERED, UNANSWERED]);
});

test('uscire da Visite e rientrare annulla la conferma, anche se la lettura arriva nel frattempo', { timeout: 10_000 }, async () => {
    const [first, second] = await arrive(code, namesakeCode);
    await confirm(first);
    await show('documenti');
    await show();
    assert.deepEqual([search(first), search(second)], [UNANSWERED, UNANSWERED]);
    await confirm(first);
    const slow = holdReading(), reading = incoming.refreshAgentIncoming();
    await slow.asked;
    await show('documenti');
    slow.release();
    await reading;
    await show();
    assert.deepEqual([search(first), search(second)], [UNANSWERED, UNANSWERED]);
});

test('una lettura in ritardo non sposta la conferma e la modalità privacy non la presta', { timeout: 10_000 }, async () => {
    const [first, second] = await arrive(code, namesakeCode), slow = holdReading(), reading = incoming.refreshAgentIncoming();
    await slow.asked;
    await confirm(second);
    slow.release();
    await reading;
    await settled();
    assert.deepEqual([search(first), search(second)], [UNANSWERED, 'confermata']);
    await privacy(true);
    await privacy(false);
    assert.deepEqual([search(first), search(second)], [UNANSWERED, 'confermata']);
});

test('se il deposito non è più autorizzato la conferma decade e non torna con l’autorizzazione', { timeout: 10_000 }, async () => {
    const [first, second] = await arrive(code, namesakeCode);
    await confirm(first);
    host.answers.set(first, { reviewBlock: 'deposit_unverified' });
    await incoming.refreshAgentIncoming();
    await settled();
    assert.deepEqual([search(first), search(second)], ['nessuna domanda', UNANSWERED]);
    host.answers.clear();
    await incoming.refreshAgentIncoming();
    await settled();
    assert.deepEqual([search(first), search(second)], [UNANSWERED, UNANSWERED]);
});

test('la ricerca autorizzata non passa a un altro ambulatorio', { timeout: 10_000 }, async () => {
    const [first, second] = await arrive(code, namesakeCode);
    const initial = host.clinic;
    await confirm(first);
    try {
        host.clinic = 'other-testing-clinic';
        await incoming.refreshAgentIncoming();
        await settled();
        assert.deepEqual([search(first), search(second)], [UNANSWERED, UNANSWERED]);
    } finally {
        host.clinic = initial;
        await incoming.refreshAgentIncoming();
        await settled();
    }
    assert.deepEqual([search(first), search(second)], [UNANSWERED, UNANSWERED]);
});

test('il passaggio diretto a un altro operatore richiede una scelta nuova', { timeout: 10_000 }, async () => {
    const [first, second] = await arrive(code, namesakeCode);
    const previous = access.user;
    await confirm(first);
    try {
        access.user = { id: randomUUID() };
        await show();
        assert.deepEqual([search(first), search(second)], [UNANSWERED, UNANSWERED]);
    } finally {
        access.user = previous;
        await show();
    }
    assert.deepEqual([search(first), search(second)], [UNANSWERED, UNANSWERED]);
});

test('una visita di un altro archivio perde la conferma e non chiede di cercare fuori', { timeout: 10_000 }, async () => {
    const [first, second] = await arrive(code, namesakeCode);
    await confirm(first);
    host.answers.set(first, { archiveGeneration: randomUUID() });
    await incoming.refreshAgentIncoming();
    await settled();
    assert.ok(says(first, 'Visita da un archivio precedente.'));
    assert.deepEqual([search(first), search(second)], ['nessuna domanda', UNANSWERED]);
    host.answers.clear();
    await incoming.refreshAgentIncoming();
    await settled();
    assert.deepEqual([search(first), search(second)], [UNANSWERED, UNANSWERED]);
});

test('una rilettura tardiva del pacchetto, spento e riacceso nel frattempo, annulla la conferma', { timeout: 10_000 }, async () => {
    const [first, second] = await arrive(code, namesakeCode);
    Object.assign(host.packs, { revision: host.packs.revision! + 2 });
    const slow = holdReading(), late = refreshTerritorialPacks();
    await slow.asked;
    await confirm(first);
    slow.release();
    await late;
    await settled();
    assert.deepEqual([search(first), search(second)], [UNANSWERED, UNANSWERED]);
});

test('il pacchetto perso e ritrovato mentre le visite sono nascoste annulla la conferma', { timeout: 10_000 }, async () => {
    const [first, second] = await arrive(code, namesakeCode);
    await confirm(first);
    await privacy(true);
    for (const preset of ['core+it', 'core+it+lom'] as const) {
        Object.assign(host.packs, { revision: host.packs.revision! + 1, preset });
        await refreshTerritorialPacks();
        await settled();
    }
    await privacy(false);
    assert.deepEqual([search(first), search(second)], [UNANSWERED, UNANSWERED]);
});

test('dalla domanda alla scheda: nome scritto a mano, fonte visibile, una sola visita registrata', { timeout: 10_000 }, async () => {
    const [first, second] = await arrive(code, namesakeCode), before = [entries().length, charts().length];
    posts.length = 0;
    for (const visitId of [first, second]) {
        assert.ok(says(visitId, 'Nessun nome trovato che corrisponda al codice.'));
        assert.match(region(visitId).textContent, /Il suo codice fiscale è [A-Z\d]{16}[^\n]*?Trascrizione/u);
        assert.deepEqual([handlers(input(visitId, 'Nome')).value, handlers(input(visitId, 'Cognome')).value], ['', '']);
        assert.equal(buttons(CREATE, region(visitId))[0]?.getAttribute('disabled'), '');
    }
    await confirm(first);
    await write(first, 'Nome', 'Xdemo');
    await write(first, 'Cognome', 'Zcase');
    assert.deepEqual([search(first), search(second), says(first, 'Il nome corrisponde al codice'), says(second, 'Il nome corrisponde al codice')], ['nessuna domanda', UNANSWERED, true, false]);
    assert.deepEqual([handlers(input(second, 'Nome')).value, posts.length], ['', 0]);

    await confirm(second);
    await press(buttons(CREATE, region(first))[0]);
    await settled();
    assert.deepEqual([posts.length, entries().slice(before[0]), charts().length], [1, [first], before[1]! + 1]);
    const created = charts().find((chart: { id: string }) => chart.id === first);
    assert.deepEqual([created.firstName, created.lastName, created.taxCode], ['Xdemo', 'Zcase', code]);
    const audited = (visitId: string) => database.prepare("SELECT event_type FROM audit_events WHERE subject_ref=? AND event_type IN ('patient.created','agent.visit.applied') ORDER BY event_type").pluck().all(visitId);
    assert.deepEqual([audited(first), audited(second)], [['agent.visit.applied', 'patient.created'], []]);

    assert.ok(says(second, 'Schede con un nome simile'));
    assert.equal(search(second), 'nessuna domanda');
    await choose(second, 'È un’altra persona');
    assert.deepEqual([search(second), handlers(input(second, 'Nome')).value], [UNANSWERED, '']);
});
