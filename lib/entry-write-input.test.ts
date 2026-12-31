import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareEntryCreate, prepareEntryUpdate } from './entry-write-input';

const updatedAt = '2026-11-02T10:00:00.000Z';
const visit = { type: 'visit', title: 'Controllo sintetico', content: 'Testo sintetico', date: '2026-11-01T10:00:00.000Z' };

test('la data di modifica si accetta dal web e si rifiuta dalla rete', () => {
    const update = { version: 1, title: 'Controllo sintetico', updatedAt };
    assert.equal(prepareEntryUpdate(update, 'web').ok, true);
    assert.equal(prepareEntryUpdate(update, 'network').ok, false);
    assert.equal(prepareEntryCreate({ ...visit, patientId: 'persona', updatedAt }, 'web', 'persona').ok, true);
    assert.equal(prepareEntryCreate({ ...visit, updatedAt }, 'network', 'persona').ok, false);
});

test('la rete non sceglie il paziente nel corpo e una voce non nasce senza paziente', () => {
    assert.equal(prepareEntryCreate({ ...visit, patientId: 'persona' }, 'web', 'persona').ok, true);
    assert.equal(prepareEntryCreate({ ...visit, patientId: 'persona' }, 'network', 'persona').ok, false);
    assert.deepEqual(prepareEntryCreate({ ...visit, patientId: ' ' }, 'web', ''), { ok: false, error: 'Invalid patientId', status: 400 });
});
