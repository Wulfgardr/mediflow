import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { VisitCommit } from '../visit-commit-contract';
import type { VisitCommitOutcome } from '../visit-commit-client';
import { classifyVisitCommitResponse } from '../visit-commit-client';
import type { VisitDraft } from '../visit-commit-prepare';
import { runVisitCommit } from './visit-commit-flow';

const draft: VisitDraft = { entryAttempt: '6b0b8f4e-2f1f-4a0c-9d55-1f9a5c0f0a05', patientId: 'p', ambulatoryId: 'a', expectedVersion: 3, items: [],
    entry: { type: 'visit', date: '2026-12-03T09:00:00.000Z', setting: 'ambulatory', title: 'Visita ambulatoriale', content: '<p>Nota</p>' } };

function harness(outcomes: VisitCommitOutcome[]) {
    const sent: VisitCommit[] = [];
    let prepared = 0;
    return { sent, count: () => prepared, io: {
        prepare: async (value: VisitDraft) => ({ ...value, preparedAs: ++prepared } as unknown as VisitCommit),
        send: async (command: VisitCommit) => { sent.push(command); return outcomes.shift()!; },
    } };
}

test('dopo un esito incerto Riprova rimanda lo stesso comando anche se la scheda ha cambiato versione', async () => {
    const h = harness([{ outcome: 'uncertain' }, { outcome: 'committed', receipt: { entryId: draft.entryAttempt, patientVersion: 4, auditEventId: 'e', items: [] } }]);
    const first = await runVisitCommit(draft, null, h.io);
    assert.equal(first.outcome.outcome, 'uncertain');
    const second = await runVisitCommit({ ...draft, expectedVersion: 4 }, first.prepared, h.io);
    assert.equal(second.outcome.outcome, 'committed');
    assert.equal(h.count(), 1);
    assert.equal(h.sent[0], h.sent[1]);
});

test('un rifiuto o un conflitto scartano il comando: la bozza modificata si prepara di nuovo', async () => {
    const h = harness([{ outcome: 'conflict' }, { outcome: 'rejected', status: 422, code: 'X' }, { outcome: 'uncertain' }]);
    const conflict = await runVisitCommit(draft, null, h.io);
    assert.equal(conflict.prepared, null);
    const rejected = await runVisitCommit(draft, conflict.prepared, h.io);
    assert.equal(rejected.prepared, null);
    const uncertain = await runVisitCommit(draft, rejected.prepared, h.io);
    assert.notEqual(uncertain.prepared, null);
    const edited = await runVisitCommit({ ...draft, entry: { ...draft.entry, content: '<p>Altro</p>' } }, uncertain.prepared, { ...h.io, send: async () => ({ outcome: 'uncertain' }) });
    assert.equal(h.count(), 4);
    assert.notEqual(edited.prepared?.command, uncertain.prepared?.command);
});

test('una preparazione su scheda cambiata diventa conflitto senza invio', async () => {
    const h = harness([]);
    const result = await runVisitCommit(draft, null, { ...h.io, prepare: async () => { throw new Error('Profilo cambiato'); } });
    assert.deepEqual(result, { outcome: { outcome: 'conflict' }, prepared: null });
    assert.equal(h.sent.length, 0);
});

test('le risposte del server si classificano senza scambiare un rifiuto per un esito incerto', () => {
    const command = { entryAttempt: draft.entryAttempt, items: [{ id: 'i', kind: 'diagnosis' }] } as unknown as VisitCommit;
    const receipt = { entryId: draft.entryAttempt, patientVersion: 2, auditEventId: 'a', items: [{ id: 'i', kind: 'diagnosis', sourceEntryId: draft.entryAttempt }] };
    assert.equal(classifyVisitCommitResponse(200, receipt, command).outcome, 'committed');
    assert.equal(classifyVisitCommitResponse(200, { ...receipt, entryId: 'x' }, command).outcome, 'uncertain');
    assert.equal(classifyVisitCommitResponse(409, { code: 'VERSION_CONFLICT' }, command).outcome, 'conflict');
    assert.deepEqual(classifyVisitCommitResponse(422, { code: 'VISIT_DRUG_UNKNOWN' }, command), { outcome: 'rejected', status: 422, code: 'VISIT_DRUG_UNKNOWN' });
    assert.equal(classifyVisitCommitResponse(503, null, command).outcome, 'uncertain');
});

test('la visita prende l’ambulatorio selezionato nella sessione, anche se la scheda ha un altro ambulatorio principale', async t => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { cookie: 'mediflow_auth_control=x; ambulatory_id=sede%20secondaria' } });
    t.after(() => { if (previous) Object.defineProperty(globalThis, 'document', previous); else Reflect.deleteProperty(globalThis, 'document'); });
    const { patientDocumentScope } = await import('../patient-document-create-client');
    assert.equal(await patientDocumentScope(async () => 'sede-principale'), 'sede secondaria');
});
