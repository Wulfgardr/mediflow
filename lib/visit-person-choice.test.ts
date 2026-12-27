import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, useSyncExternalStore } from 'react';
import { handlers } from './test-fixtures/minimal-dom.ts';
import { addChart, buttons, charts, close, container, database, deposit, entries, holdReading, incoming, mount, outside, posts, press, settled } from './test-fixtures/visit-queue-host.ts';

const { VisitQueue } = await import('../app/da-decidere/visit-queue.tsx');
const Queue = () => createElement(VisitQueue, useSyncExternalStore(incoming.subscribeAgentIncoming, incoming.agentIncomingSnapshot, incoming.agentIncomingServerSnapshot));
mount(createElement(Queue));

const list = (label: string) => container.all().find(node => node.getAttribute('aria-label') === label)?.childNodes ?? [];
const apply = () => buttons('Applica la visita')[0];

test.after(close);

const dictated = 'Paziente Xdemo Zcase. Tosse da tre giorni. È qui la figlia, la signora Xdema Zcase.';

test('dal deposito senza codice né documenti alla scheda scelta fra due omonimi, senza uscire da MediFlow', { timeout: 10_000 }, async () => {
    const first = addChart(), second = addChart({ birthYear: 1985 }), before = entries();
    await deposit(dictated);
    assert.match(container.textContent, /Paziente senza codice fiscale/u);
    assert.deepEqual(list('Nomi letti').map(row => row.textContent), [
        'Xdemo ZcasePaziente Xdemo Zcase.TrascrizioneUsa per una nuova scheda',
        'Xdema ZcaseTosse da tre giorni. È qui la figlia, la signora Xdema Zcase.TrascrizioneLa frase nomina un familiare o un accompagnatore.',
    ]);
    assert.deepEqual([list('Schede').length, apply()?.getAttribute('disabled')], [0, '']);

    await press(buttons('Xdemo Zcase')[0]);
    assert.deepEqual(list('Schede').map(row => /anno stimato \d+/u.exec(row.textContent)?.[0]), ['anno stimato 1950', 'anno stimato 1985']);
    assert.deepEqual([buttons('È questa persona').length, apply()?.getAttribute('disabled')], [2, '']);
    assert.deepEqual([entries(), posts], [before, []]);

    await press(buttons('È questa persona')[0]);
    assert.match(container.textContent, /anno stimato 1950/u);
    assert.equal(apply()?.getAttribute('disabled'), null);
    await press(buttons('Cambia scheda')[0]);
    assert.equal(apply()?.getAttribute('disabled'), '');
    await press(buttons('Xdemo Zcase')[0]);
    await press(buttons('È questa persona')[1]);
    await press(apply());
    await settled();
    assert.deepEqual([entries().slice(before.length), entries().includes(first), posts.length], [[second], false, 1]);
    assert.deepEqual(outside(), [[], [], []]);
});

test('una lettura della prima persona arrivata dopo la seconda scelta non cambia il destinatario', { timeout: 10_000 }, async () => {
    database.prepare('DELETE FROM agent_cassettes').run();
    posts.length = 0;
    const second = addChart({ firstName: 'Xone', lastName: 'Zsample', birthYear: 1985 }), first = addChart({ firstName: 'Xone', lastName: 'Zsample' }), before = entries();
    const visitId = await deposit('Paziente Xone Zsample. Tosse.');
    await press(buttons('Xone Zsample')[0]);
    const slow = holdReading();
    const row = (year: number) => list('Schede').find(node => node.textContent.includes(`anno stimato ${year}`))!;
    handlers(buttons('È questa persona', row(1950))[0]!).onClick!({});
    await slow.asked;
    const revision = incoming.agentIncomingSnapshot().visits[0]!.visit.cassette.revision;
    const changed = incoming.chooseAgentRecipient(`${visitId}:${revision}`, { chartId: second, owners: {} });
    slow.release();
    await changed;
    await settled();
    assert.equal(incoming.agentIncomingSnapshot().visits[0]?.patient?.id, second);
    await press(apply());
    assert.deepEqual([entries().slice(before.length), entries().includes(first)], [[second], false]);
    assert.deepEqual(outside(), [[], [], []]);
});

test('l’accompagnatore non diventa il paziente: resta la fonte e manca il pulsante per creare la scheda', { timeout: 10_000 }, async () => {
    database.prepare('DELETE FROM agent_cassettes').run();
    posts.length = 0;
    const before = charts().length;
    await deposit('È qui la figlia, la signora Xdema Zcase. Tosse da tre giorni.');
    assert.deepEqual(list('Nomi letti').map(row => row.textContent), ['Xdema ZcaseÈ qui la figlia, la signora Xdema Zcase.TrascrizioneLa frase nomina un familiare o un accompagnatore.']);
    assert.equal(buttons('Usa per una nuova scheda').length, 0);
    assert.deepEqual([apply()?.getAttribute('disabled'), charts().length, posts.length, outside()], ['', before, 0, [[], [], []]]);
});
