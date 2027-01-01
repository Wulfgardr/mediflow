import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { createElement, useSyncExternalStore } from 'react';
import { handlers, type SyntheticNode } from './test-fixtures/minimal-dom.ts';
import { addChart, buttons, close, container, database, deposit, entries, incoming, lock, mount, outside, posts, unlock } from './test-fixtures/visit-queue-host.ts';

const { VisitQueue } = await import('../app/da-decidere/visit-queue.tsx');
const Queue = () => createElement(VisitQueue, useSyncExternalStore(incoming.subscribeAgentIncoming, incoming.agentIncomingSnapshot, incoming.agentIncomingServerSnapshot));
mount(createElement(Queue));

const inbox = '/api/agent-mandates/incoming', realFetch = globalThis.fetch, realTimeout = globalThis.setTimeout;
type Reading = { visitId: string; answer(): void };
const readings: Reading[] = [], ticks: Array<() => void> = [];
let holding = false, decision: PromiseWithResolvers<void> | undefined, queueReads = 0, arrived = () => {}, posted = () => {};
let answerDecision: (() => Response) | undefined, answerQueue: (() => Promise<Response>) | undefined;
const decided: string[] = [];
const held = (count: number) => new Promise<void>(resolve => {
    arrived = () => { if (readings.length >= count) resolve(); };
    arrived();
});

mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(input), 'http://127.0.0.1'), visitId = searchParams.get('visit');
    if (pathname === '/api/agent-mandates/confirmation') return Response.json(null);
    if (pathname === inbox + '/items') {
        const { visitId, itemId, decision: asked }: { visitId: string; itemId?: string; decision: string } = JSON.parse(String(init?.body));
        decided.push(visitId);
        posted();
        await decision?.promise;
        if (answerDecision) return answerDecision();
        database.prepare('DELETE FROM agent_cassettes WHERE id=?').run(visitId);
        return Response.json({ visitId, eventId: 'synthetic-discard', ...(itemId ? { status: 'decided', itemId, decision: asked } : { status: 'discarded' }) });
    }
    if (pathname === inbox && !visitId && init?.method !== 'POST') {
        queueReads++;
        if (answerQueue) return answerQueue();
    }
    const response = await realFetch(input, init);
    if (!holding || !visitId) return response;
    const late = Promise.withResolvers<void>();
    readings.push({ visitId, answer: late.resolve });
    arrived();
    await late.promise;
    return response;
});
mock.method(globalThis, 'setTimeout', (run: () => void, delay?: number, ...rest: unknown[]) => {
    if (delay !== 5000) return realTimeout(run, delay, ...rest);
    ticks.push(run);
    return realTimeout(() => {}, 0);
});
Object.defineProperty(globalThis, 'location', { configurable: true, value: { pathname: '/da-decidere' } });

let observe = () => {};
const turn = async () => { await new Promise(resolve => { realTimeout(resolve, 10); }); observe(); };
async function until(reached: () => boolean, missing: string) {
    for (let attempt = 0; attempt < 200; attempt++) {
        if (reached()) return;
        await turn();
    }
    assert.fail(missing);
}
const idle = () => { const { busy, refreshing } = incoming.agentIncomingSnapshot(); return !busy && !refreshing; };
const visitRegion = (visitId: string) => container.all().find(node => node.getAttribute('aria-label') === 'Visita ' + visitId) ?? assert.fail('visita assente');
const applyButton = (visitId: string) => buttons('Applica la visita', visitRegion(visitId))[0];
const enabled = (visitId: string) => applyButton(visitId)?.getAttribute('disabled') === null;
const described = (region: SyntheticNode, id: string) => region.all().find(node => node.getAttribute('id') === id)?.textContent;

async function start() {
    holding = false;
    decision = answerDecision = answerQueue = undefined;
    readings.length = ticks.length = posts.length = decided.length = 0;
    database.prepare('DELETE FROM agent_cassettes').run();
    await incoming.refreshAgentIncoming();
    const older = addChart({ birthYear: 1985 }), elder = addChart({ birthYear: 1950 }), before = entries();
    const visitId = await deposit('Paziente Xdemo Zcase. Tosse da tre giorni.');
    const { revision } = incoming.agentIncomingSnapshot().visits.find(({ visit }) => visit.cassette.id === visitId)!.visit.cassette;
    let current = '';
    const wrong: string[] = [];
    const years = new Map<string, string>([[older, 'anno stimato 1985'], [elder, 'anno stimato 1950']]);
    const check = () => {
        const shown = incoming.agentIncomingSnapshot().visits.find(({ visit }) => visit.cassette.id === visitId)?.patient?.id;
        if (shown && shown !== current) wrong.push('coda');
    };
    observe = () => {
        const region = container.all().find(node => node.getAttribute('aria-label') === 'Visita ' + visitId);
        if (region && enabled(visitId) && !described(region, `visita-${visitId}-destinatario`)?.includes(years.get(current) ?? 'nessuna scheda')) wrong.push('pulsante');
    };
    const stop = incoming.subscribeAgentIncoming(check);
    const pending: Array<Promise<void>> = [];
    return {
        older, elder, visitId, before,
        choose(chartId: string) {
            current = chartId;
            const read = incoming.chooseAgentRecipient(`${visitId}:${revision}`, { chartId, owners: {} });
            pending.push(read);
            return read;
        },
        async ready(chartId: string) {
            await until(() => enabled(visitId), 'la scheda scelta resta spenta dopo la risposta');
            await Promise.all(pending);
            await until(idle, 'la coda resta in lettura');
            assert.equal(incoming.agentIncomingSnapshot().visits.find(({ visit }) => visit.cassette.id === visitId)?.patient?.id, chartId);
            assert.ok(described(visitRegion(visitId), `visita-${visitId}-destinatario`)?.includes(years.get(chartId)!));
            stop();
            observe = () => {};
            assert.deepEqual([wrong, entries(), posts, outside()], [[], before, [], [[], [], []]]);
        },
    };
}
async function tick() {
    await until(() => ticks.length > 0, 'la rilettura periodica non riparte');
    ticks.shift()!();
}
const orders = <T>(values: readonly T[]): T[][] => values.length < 2 ? [[...values]]
    : values.flatMap((value, index) => orders(values.filter((_, other) => other !== index)).map(rest => [value, ...rest]));

test.afterEach(() => {
    holding = false;
    observe = () => {};
    decision?.resolve();
    answerDecision = answerQueue = undefined;
    readings.forEach(reading => reading.answer());
});
test.after(() => {
    Reflect.deleteProperty(globalThis, 'location');
    close();
});

test('le risposte di A, B e A arrivate in qualsiasi ordine accendono solo l’ultima scelta', { timeout: 60_000 }, async () => {
    for (const order of orders([0, 1, 2])) {
        const visit = await start();
        holding = true;
        for (const [index, chartId] of [visit.elder, visit.older, visit.elder].entries()) {
            visit.choose(chartId);
            await until(() => readings.length === index + 1, 'la nuova scelta non parte');
        }
        for (const index of order) {
            readings[index]!.answer();
            await turn();
            if (!order.slice(0, order.indexOf(index) + 1).includes(2)) assert.equal(enabled(visit.visitId), false);
        }
        await visit.ready(visit.elder);
        assert.equal(readings.length, 3);
    }
});

test('un cambio A, B e A prima di ogni risposta legge una volta l’ultima scelta', { timeout: 20_000 }, async () => {
    const visit = await start();
    holding = true;
    for (const chartId of [visit.elder, visit.older, visit.elder]) visit.choose(chartId);
    await until(() => readings.length > 0, 'la scelta non viene letta');
    assert.equal(enabled(visit.visitId), false);
    readings[0]!.answer();
    await visit.ready(visit.elder);
    assert.equal(readings.length, 1);
});

for (const late of [false, true])
    test('la rilettura periodica prima e durante la scelta non la sostituisce: ' + (late ? 'risponde dopo' : 'risponde prima'), { timeout: 20_000 }, async t => {
        const visit = await start(), stop = incoming.startAgentIncoming();
        t.after(stop);
        await until(() => ticks.length > 0, 'la prima lettura non finisce');
        visit.choose(visit.older);
        await until(() => enabled(visit.visitId), 'la prima scelta resta spenta');
        await until(idle, 'la coda resta in lettura');
        holding = true;
        await tick();
        await until(() => readings.length === 1, 'la rilettura periodica non parte');
        visit.choose('');
        await until(() => readings.length === 2, 'il ritorno all’elenco non parte');
        visit.choose(visit.elder);
        await until(() => readings.length === 3, 'la nuova scelta non parte');
        await tick();
        await turn();
        assert.deepEqual([readings.length, enabled(visit.visitId)], [3, false]);
        for (const reading of late ? [readings[2]!, readings[0]!, readings[1]!] : readings.slice()) { reading.answer(); await turn(); }
        await visit.ready(visit.elder);
    });

test('uno scarto su un’altra visita non lascia spenta la scheda appena scelta', { timeout: 20_000 }, async () => {
    const visit = await start(), other = await deposit('Paziente Xone Zsample. Febbre.');
    const cassette = incoming.agentIncomingSnapshot().visits.find(({ visit: { cassette } }) => cassette.id === other)!.visit.cassette;
    holding = true;
    decision = Promise.withResolvers<void>();
    visit.choose(visit.elder);
    await until(() => readings.length === 1, 'la scelta non viene letta');
    const discarded = incoming.discardIncomingAgentVisit(cassette);
    const locked = () => visitRegion(visit.visitId).all().find(node => node.nodeName === 'FIELDSET')?.getAttribute('disabled');
    await until(() => locked() === '', 'durante la scrittura si può cambiare scheda');
    readings[0]!.answer();
    await turn();
    assert.equal(enabled(visit.visitId), false);
    holding = false;
    decision.resolve();
    await discarded;
    await visit.ready(visit.elder);
});

test('dalla schermata, cambiare scheda durante la lettura accende quella scelta per ultima', { timeout: 20_000 }, async () => {
    const visit = await start();
    const press = (label: string, within?: SyntheticNode) => handlers(buttons(label, within)[0] ?? assert.fail(label)).onClick!({});
    const row = (year: number) => container.all().find(node => node.nodeName === 'LI' && node.textContent.includes(`anno stimato ${year}`) && buttons('È questa persona', node).length > 0) ?? assert.fail(String(year));
    press('Xdemo Zcase');
    await until(() => buttons('È questa persona').length > 1, 'le schede non compaiono');
    press('È questa persona', row(1985));
    await until(() => enabled(visit.visitId), 'la prima scelta resta spenta');
    await until(idle, 'la coda resta in lettura');
    holding = true;
    press('Cambia scheda');
    await until(() => buttons('È questa persona').length > 1 && readings.length === 1, 'l’elenco non torna');
    press('È questa persona', row(1950));
    await until(() => readings.length === 2, 'la seconda scelta non viene letta');
    assert.equal(enabled(visit.visitId), false);
    readings[1]!.answer();
    await until(() => enabled(visit.visitId), 'la seconda scelta resta spenta');
    readings[0]!.answer();
    await turn();
    assert.match(described(visitRegion(visit.visitId), `visita-${visit.visitId}-destinatario`) ?? '', /anno stimato 1950/u);
    assert.deepEqual([entries(), posts], [visit.before, []]);
});

const shownVisit = (visitId: string) => incoming.agentIncomingSnapshot().visits.find(({ visit }) => visit.cassette.id === visitId);
const shownPatient = (visitId: string) => shownVisit(visitId)?.patient?.id;
const discard = (visitId: string) => incoming.discardIncomingAgentVisit(shownVisit(visitId)!.visit.cassette);

async function withOtherChosen() {
    const visit = await start(), other = await deposit('Paziente Xdemo Zcase. Febbre da ieri.');
    await incoming.chooseAgentRecipient(`${other}:${shownVisit(other)!.visit.cassette.revision}`, { chartId: visit.older, owners: {} });
    return { visit, other };
}
async function interrupted(write = discard) {
    const { visit, other } = await withOtherChosen(), started = Promise.withResolvers<void>();
    posted = started.resolve;
    holding = true;
    decision = Promise.withResolvers<void>();
    queueReads = 0;
    const chosen = visit.choose(visit.elder);
    await held(1);
    holding = false;
    const written = write(other);
    await started.promise;
    return { visit, other, chosen, written, release: decision.resolve };
}

const notDecided = 'Questa richiesta non è stata accolta. Rileggi la visita.', uncertain = 'Ricevuta non verificabile. Controlla la visita prima di decidere di nuovo.';
const outcomes: Array<[string, (() => Response) | undefined, string | undefined]> = [
    ['accolto', undefined, undefined],
    ['rifiutato', () => Response.json({ status: 'not_decided' }, { status: 409 }), notDecided],
    ['senza risposta', () => { throw new TypeError('synthetic network failure'); }, uncertain],
];
for (const [name, answer, message] of outcomes)
    test(`uno scarto ${name} parte una volta e la scheda scelta viene riletta una volta`, { timeout: 20_000 }, async () => {
        const { visit, other, chosen, written, release } = await interrupted();
        answerDecision = answer;
        release();
        await Promise.all([written, chosen]);
        assert.deepEqual([decided, queueReads, shownPatient(visit.visitId)], [[other], 2, visit.elder]);
        assert.equal(incoming.agentIncomingSnapshot().applicationErrors.get(other)?.message, message);
        assert.equal(Boolean(shownVisit(other)), message !== undefined);
        await visit.ready(visit.elder);
    });

test('la decisione su una sola voce non lascia spenta la scheda appena scelta', { timeout: 20_000 }, async () => {
    const { visit, other, chosen, written, release } = await interrupted(async visitId => {
        const review = shownVisit(visitId)!;
        assert.equal(await incoming.decideAgentVisitItem(review, review.visit.items[0]!.id, 'discard'), true);
    });
    release();
    await Promise.all([written, chosen]);
    assert.deepEqual([decided, queueReads, shownPatient(visit.visitId)], [[other], 2, visit.elder]);
    await visit.ready(visit.elder);
});

test('un secondo scarto durante la ripetizione la fa ripartire ancora', { timeout: 20_000 }, async () => {
    const visit = await start(), others = [await deposit('Paziente Xone Zsample. Febbre.'), await deposit('Paziente Xtwo Zsample. Tosse.')];
    holding = true;
    queueReads = 0;
    const chosen = visit.choose(visit.elder);
    for (const [index, other] of others.entries()) {
        await Promise.race([held(index + 1), chosen]);
        await discard(other);
    }
    await Promise.race([held(3), chosen]);
    readings.at(-1)!.answer();
    await chosen;
    assert.deepEqual([decided, queueReads, shownPatient(visit.visitId)], [others, 3, visit.elder]);
    await visit.ready(visit.elder);
});

test('una scelta cambiata durante lo scarto viene letta al posto della precedente', { timeout: 20_000 }, async () => {
    const { visit, chosen, written, release } = await interrupted();
    const last = visit.choose(visit.older);
    release();
    await Promise.all([written, chosen, last]);
    assert.deepEqual([queueReads, shownPatient(visit.visitId)], [2, visit.older]);
    await visit.ready(visit.older);
});

test('dopo Applica, che rilegge già la coda, la scelta non la rilegge di nuovo', { timeout: 20_000 }, async () => {
    const { visit, other } = await withOtherChosen();
    holding = true;
    queueReads = 0;
    const chosen = visit.choose(visit.elder);
    await held(1);
    holding = false;
    assert.equal(await incoming.applyReviewedAgentVisits([other]), 1);
    await chosen;
    assert.deepEqual([queueReads, shownPatient(visit.visitId), shownVisit(other)], [2, visit.elder, undefined]);
    assert.deepEqual([entries().slice(visit.before.length), posts.length], [[visit.older], 1]);
});

test('una scelta fatta mentre Applica rilegge la coda viene letta dopo', { timeout: 20_000 }, async () => {
    const { visit, other } = await withOtherChosen();
    queueReads = 0;
    const asked = Promise.withResolvers<void>();
    answerQueue = async () => {
        answerQueue = undefined;
        holding = true;
        asked.resolve();
        return realFetch(inbox);
    };
    const applied = incoming.applyReviewedAgentVisits([other]);
    await asked.promise;
    await held(1);
    holding = false;
    const chosen = visit.choose(visit.elder);
    readings[0]!.answer();
    assert.equal(await applied, 1);
    await chosen;
    assert.deepEqual([queueReads, shownPatient(visit.visitId)], [2, visit.elder]);
});

for (const [name, end, resume] of [
    ['chiusa la schermata', (stop: () => void) => stop(), () => incoming.refreshAgentIncoming()],
    ['bloccata la sessione', (stop: () => void) => { lock(); stop(); }, () => unlock()],
] as const)
    test(`${name}, la scelta interrotta non riempie di nuovo la coda`, { timeout: 20_000 }, async t => {
        const { visit, chosen, written, release } = await interrupted();
        const stop = incoming.startAgentIncoming();
        t.after(stop);
        end(stop);
        release();
        await Promise.all([written, chosen]);
        const { visits, busy, refreshing } = incoming.agentIncomingSnapshot();
        assert.deepEqual([queueReads, visits, busy, refreshing], [1, [], false, false]);
        await resume();
        assert.equal(shownVisit(visit.visitId)?.recipient?.choice.chartId, '');
    });

for (const started of [false, true])
    test('chiudere la schermata svuota la scelta ' + (started ? 'in lettura' : 'ancora in attesa'), { timeout: 20_000 }, async t => {
        const visit = await start();
        const stop = incoming.startAgentIncoming();
        t.after(stop);
        await incoming.refreshAgentIncoming();
        queueReads = 0;
        holding = started;
        const chosen = visit.choose(visit.elder);
        if (started) await held(1);
        stop();
        holding = false;
        readings.forEach(reading => reading.answer());
        await chosen;
        const { visits, busy, refreshing } = incoming.agentIncomingSnapshot();
        assert.deepEqual([queueReads, visits.length, busy, refreshing], [started ? 1 : 0, 0, false, false]);
        assert.deepEqual([entries(), posts, outside()], [visit.before, [], [[], [], []]]);
    });

for (const [name, answer, message] of [
    ['rifiutata', async () => Response.json(null, { status: 503 }), 'Cassetta non disponibile. Riprova.'],
    ['senza risposta', () => new Promise<Response>(() => {}), 'La coda non è aggiornata: MediFlow non ha risposto. Premi «Aggiorna».'],
] as const)
    test(`una rilettura ${name} si ferma con un messaggio e «Aggiorna» recupera la scelta`, { timeout: 20_000 }, async () => {
        const { visit, chosen, written, release } = await interrupted();
        const limit = new AbortController(), timeout = mock.method(AbortSignal, 'timeout', () => limit.signal);
        answerQueue = () => {
            const response = answer();
            queueMicrotask(() => { if (name === 'senza risposta') limit.abort(); });
            return response;
        };
        release();
        await Promise.all([written, chosen]);
        timeout.mock.restore();
        const { error, busy, refreshing } = incoming.agentIncomingSnapshot();
        assert.deepEqual([queueReads, error, busy, refreshing, shownPatient(visit.visitId)], [2, message, false, false, undefined]);
        answerQueue = undefined;
        await incoming.refreshAgentIncoming();
        assert.deepEqual([queueReads, incoming.agentIncomingSnapshot().error], [3, null]);
        await visit.ready(visit.elder);
    });
