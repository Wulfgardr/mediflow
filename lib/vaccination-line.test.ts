import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { z } from 'zod';
import {
    formatVaccinationLine,
    parseVaccinationLine,
    scanVaccinationLines,
    vaccinationCheckupDateIso,
    vaccinationCheckupNote,
    vaccinationCheckupTitle,
} from './vaccination-line';

const recordSchema = z.object({
    vaccine: z.string(),
    dose: z.string().optional(),
    lot: z.string().optional(),
    site: z.string().optional(),
    followUpDate: z.string().optional(),
}).strict();

const examplesSchema = z.object({
    schema: z.literal('mediflow.vaccination-line-examples.v1'),
    valid: z.array(z.object({ name: z.string(), line: z.string(), canonical: z.string(), record: recordSchema })),
    invalid: z.array(z.object({ name: z.string(), line: z.string(), reason: z.string() })),
    formatInvalid: z.array(z.object({ name: z.string(), record: recordSchema })),
}).strict();

const examples = examplesSchema.parse(
    JSON.parse(readFileSync('native/contracts/vaccination-line-examples.v1.json', 'utf8')),
);

test('gli esempi condivisi validi si leggono e si riscrivono in forma canonica', () => {
    for (const item of examples.valid) {
        const parsed = parseVaccinationLine(item.line);
        assert.deepEqual(parsed, { ok: true, value: item.record }, item.name);
        assert.equal(formatVaccinationLine(item.record), item.canonical, item.name);
        assert.deepEqual(parseVaccinationLine(item.canonical), { ok: true, value: item.record }, item.name);
    }
});

test('gli esempi condivisi non validi falliscono con il motivo atteso', () => {
    for (const item of examples.invalid) {
        assert.deepEqual(parseVaccinationLine(item.line), { ok: false, reason: item.reason }, item.name);
    }
    for (const item of examples.formatInvalid) {
        assert.throws(() => formatVaccinationLine(item.record), item.name);
    }
});

test('la scansione della nota separa righe valide e righe con prefisso non leggibili senza alterare altro testo', () => {
    const note = [
        'Visita di controllo in Casa di Comunità.',
        'Vaccinazione: herpes zoster; dose 1; lotto PROVA1; sede deltoide sinistro; richiamo dal 28/02/2027',
        'Vaccinazione: antinfluenzale; campo ignoto',
        'Paziente asintomatica.',
    ].join('\n');
    const scanned = scanVaccinationLines(note);
    assert.equal(scanned.valid.length, 1);
    assert.equal(scanned.valid[0]?.record.vaccine, 'herpes zoster');
    assert.equal(scanned.valid[0]?.record.followUpDate, '2027-02-28');
    assert.equal(scanned.invalid.length, 1);
    assert.equal(scanned.invalid[0]?.line, 'Vaccinazione: antinfluenzale; campo ignoto');
    assert.equal(scanned.invalid[0]?.reason, 'invalid_field');
});

test('titolo, nota cifrata e data del richiamo seguono il formato stabilito', () => {
    assert.equal(vaccinationCheckupTitle('  herpes zoster  '), 'Richiamo vaccino: herpes zoster');
    assert.equal(vaccinationCheckupNote('2026-12-22T09:30:00.000Z', '1'), 'Dopo la dose 1 del 22/12/2026');
    assert.equal(vaccinationCheckupNote('2026-12-22T09:30:00.000Z'), 'Dopo la dose del 22/12/2026');
    const iso = vaccinationCheckupDateIso('2027-02-28');
    assert.match(iso, /^2027-02-28T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
    assert.throws(() => vaccinationCheckupDateIso('2027-02-31'));
});
