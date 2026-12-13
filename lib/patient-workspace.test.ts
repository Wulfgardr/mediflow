import test from 'node:test';
import assert from 'node:assert/strict';
import { mapCheckupsForKree8, type Kree8CheckupSource, type Kree8Patient } from './patient-workspace';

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
    assert.equal(rows[0].id, 'checkup-xyz');
});

test('il filtro Manuali raggiunge il settimo appuntamento prima del limite di sei righe', () => {
    const today = new Date();
    today.setHours(9, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);
    const input = [
        ...Array.from({ length: 6 }, (_, index) => checkup(`today-${index}`, 'p1', today)),
        checkup('tomorrow-seventh', 'p1', tomorrow),
    ];
    const before = structuredClone(input);
    const visible = mapCheckupsForKree8(input, [patient('p1', 'Persona inventata')], 'manual');
    assert.equal(visible.todayCount, 6);
    assert.equal(visible.plannedCount, 7);
    assert.deepEqual(visible.rows.map(row => row.id), ['tomorrow-seventh']);
    assert.equal(mapCheckupsForKree8(input, []).rows.length, 6);
    assert.deepEqual(input, before);
});

test('una scheda con diagnosi o sintesi illeggibili lo dice invece di contarle come assenti', async () => {
  const { buildPatientWorkspace } = await import('./patient-workspace');
  const { LOCKED_DATA_PLACEHOLDER } = await import('./locked-field-guard');
  const { UNREADABLE_LIST_SUMMARY } = await import('./encrypted-list');
  const build = (raw: Kree8Patient['raw']) => buildPatientWorkspace({ patient: { raw }, entries: [], therapies: [], checkups: [], observations: [], attachments: [] });
  const locked = build(Object.assign({ id: 'p', diagnoses: [], documentInsights: [] }, { diagnoses: LOCKED_DATA_PLACEHOLDER, documentInsights: LOCKED_DATA_PLACEHOLDER }));
  assert.ok(UNREADABLE_LIST_SUMMARY.diagnoses);
  assert.equal(locked.documentInsightCount, null);
  assert.deepEqual(locked.codingHints, [UNREADABLE_LIST_SUMMARY.diagnoses]);
  const empty = build({ id: 'p' });
  assert.equal(empty.documentInsightCount, 0);
  assert.deepEqual(empty.codingHints, ['Diagnosi da collegare a codifica clinica']);
});
