import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesOpenCheckup, mapCheckupsForKree8, type Kree8CheckupSource, type Kree8Patient } from './patient-workspace';
import type { DocumentInsight, Patient } from './db';

/* The agenda keyed its rows on `time + title`, and the row type did not
   carry the checkup id at all. Two patients seen at the same hour for the same
   reason — an ordinary morning in a clinic — produced one key, and React's
   documented behaviour for duplicate keys is that children may be duplicated or
   omitted. An appointment silently missing from a clinical agenda is not a
   rendering detail, so identity is asserted here rather than left to review. */

const inTwoHours = () => {
    const date = new Date();
    date.setHours(date.getHours() + 2, 0, 0, 0);
    return date;
};

function patient(id: string, name: string): Kree8Patient {
    return { id, name, code: `CF-${id}` } as Kree8Patient;
}

function checkup(id: string, patientId: string, date: Date): Kree8CheckupSource {
    return { id, patientId, date, title: 'Controllo', status: 'pending' };
}

test('due appuntamenti identici per ora e titolo restano due righe distinte', () => {
    const when = inTwoHours();
    const { rows } = mapCheckupsForKree8(
        [checkup('checkup-a', 'p1', when), checkup('checkup-b', 'p2', when)],
        [patient('p1', 'Anna Rossi'), patient('p2', 'Marco Bianchi')],
    );

    assert.equal(rows.length, 2, 'nessuna riga deve sparire');
    assert.deepEqual(rows.map((row) => row.id), ['checkup-a', 'checkup-b']);

    // The property that matters: the keys the list renders with are distinct.
    assert.equal(new Set(rows.map((row) => row.id)).size, 2);
    // And the old key would not have been. This is what the test is guarding.
    assert.equal(new Set(rows.map((row) => row.time + row.title)).size, 1);
});

test("l'identificatore della riga e quello del controllo, non un indice", () => {
    const { rows } = mapCheckupsForKree8(
        [checkup('checkup-xyz', 'p1', inTwoHours())],
        [patient('p1', 'Anna Rossi')],
    );
    assert.equal(rows[0]?.id, 'checkup-xyz');
});

test('la conferma richiede un controllo aperto, invariato e con versione verificata', () => {
    const date = new Date(2032, 11, 17, 9);
    const unversioned = { id: 'c', patientId: 'p', title: 'Controllo', date, createdAt: date, status: 'pending' as const };
    const current = { ...unversioned, version: 3 };
    const [row] = mapCheckupsForKree8([current], []).rows;
    assert.ok(row);
    assert.equal(matchesOpenCheckup(row, unversioned), false);
    assert.ok(matchesOpenCheckup(row, current));
    assert.ok(matchesOpenCheckup({ ...row, checkupVersion: undefined }, current));
    for (const change of [{ id: 'x' }, { patientId: 'x' }, { title: 'Altro' }, { date: new Date(0) },
        { status: 'completed' as const }, { status: 'cancelled' as const }, { version: 4 }]) {
        assert.equal(matchesOpenCheckup(row, { ...current, ...change }), false);
    }
});

test('l’agenda conserva scaduti, oggi e prossimi rispetto al giorno richiesto', () => {
    const input = Array.from({ length: 14 }, (_, i) => ({
        ...checkup(String(i), i ? 'p1' : 'assente', new Date(2032, 11, i < 2 ? 16 : i < 11 ? 17 : 18, 9)), version: 3,
    })).reverse();
    const { rows, todayCount, plannedCount } = mapCheckupsForKree8(input, [patient('p1', 'Persona inventata')], new Date(2032, 11, 17).getTime());
    assert.deepEqual([rows.length, todayCount, plannedCount], [14, 9, 14]);
    assert.deepEqual(rows.map(row => row.filterCategory), [...Array(2).fill('overdue'), ...Array(9).fill('today'), ...Array(3).fill('upcoming')]);
    assert.ok(rows[0] && rows[1] && rows[2] && rows[11]);
    assert.deepEqual([rows[0].pill, rows[0].pillLabel, rows[2].pillLabel], ['critical', 'Scaduto', 'Oggi']);
    assert.deepEqual([rows[0].dateLabel, rows[2].dateLabel, rows[11].dateLabel], ['16 dic', undefined, '18 dic']);
    assert.equal(rows[1].patientHref, undefined);
    assert.equal(rows[0].patientHref, '/patients/p1/modules#follow-up');
    assert.equal(rows[0].checkupVersion, 3);
    assert.equal(input[0]?.id, '13');
});

test('una scheda con diagnosi illeggibili lo dice invece di contarle come assenti', async () => {
  const { buildPatientWorkspace } = await import('./patient-workspace');
  const { LOCKED_DATA_PLACEHOLDER } = await import('./locked-field-guard');
  const { UNREADABLE_LIST_SUMMARY } = await import('./encrypted-list');
  const build = (raw: Kree8Patient['raw']) => buildPatientWorkspace({ patient: { raw }, entries: [], therapies: [], checkups: [], observations: [], attachments: [] });
  const locked = build(Object.assign({ id: 'p', diagnoses: [], documentInsights: [] }, { diagnoses: LOCKED_DATA_PLACEHOLDER, documentInsights: LOCKED_DATA_PLACEHOLDER }));
  assert.ok(UNREADABLE_LIST_SUMMARY.diagnoses);
  assert.deepEqual(locked.codingHints, [UNREADABLE_LIST_SUMMARY.diagnoses]);
  const empty = build({ id: 'p' });
  assert.deepEqual(empty.codingHints, ['Diagnosi da collegare a codifica clinica']);
});

test('la riga leggera della directory non diventa zero sintesi: senza scheda completa il conteggio resta non disponibile', async () => {
  const { readDocumentInsightCount } = await import('./patient-workspace');
  const { LOCKED_DATA_PLACEHOLDER } = await import('./locked-field-guard');
  const insight: DocumentInsight = { id: 'i', date: new Date(2026, 0, 1), fileName: 'referto-inventato.pdf', rawMarkdown: 'Testo inventato', summary: 'Sintesi inventata' };
  const locked: Pick<Patient, 'documentInsights'> = {};
  Reflect.set(locked, 'documentInsights', LOCKED_DATA_PLACEHOLDER);
  assert.equal(readDocumentInsightCount(undefined), undefined);
  assert.equal(readDocumentInsightCount({ documentInsights: [insight, { ...insight, id: 'j' }] }), 2);
  assert.equal(readDocumentInsightCount(locked), null);
  assert.equal(readDocumentInsightCount({}), 0);
});
