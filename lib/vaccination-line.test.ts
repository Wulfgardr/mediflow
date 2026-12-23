import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { z } from 'zod';
import { clinicalRichTextToPlainText } from './clinical-rich-text';
import {
    changedVaccinationFollowUps,
    derivedCheckupId,
    deriveVaccinationCheckups,
    formatVaccinationLine,
    hasForbiddenVaccinationChar,
    parseVaccinationLine,
    scanVaccinationLines,
    unreadableVaccinationMessage,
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

test('la scansione riconosce righe in elenco puntato e grassetto e cita la riga illeggibile se sono piu di una', () => {
    const html = '<p>Visita in Casa di Comunità.</p><ul><li><strong>Vaccinazione: herpes zoster; dose 1; richiamo dal 1/3/2027</strong></li><li>Vaccinazione: antinfluenzale; campo ignoto</li></ul>';
    const scanned = scanVaccinationLines(clinicalRichTextToPlainText(html));
    assert.equal(scanned.valid.length, 1);
    assert.equal(scanned.valid[0]?.record.vaccine, 'herpes zoster');
    assert.equal(scanned.valid[0]?.record.followUpDate, '2027-03-01');
    assert.equal(scanned.invalid.length, 1);
    assert.equal(scanned.invalid[0]?.line, 'Vaccinazione: antinfluenzale; campo ignoto');
    assert.equal(
        unreadableVaccinationMessage(scanned),
        'Riga della vaccinazione non riconosciuta («Vaccinazione: antinfluenzale; campo ignoto»): il richiamo non verrà creato.',
    );
    const singleInvalid = scanVaccinationLines('Vaccinazione: antinfluenzale; campo ignoto');
    assert.equal(
        unreadableVaccinationMessage(singleInvalid),
        'Riga della vaccinazione non riconosciuta: il richiamo non verrà creato.',
    );
});

test('i richiami si ricavano dal testo, seguono modifiche e cancellazioni, distinguono dosi diverse e deduplicano righe identiche', () => {
    const twoDosesSameDay = [
        'Vaccinazione: herpes zoster; dose 1; richiamo dal 28/02/2027',
        'Vaccinazione: herpes zoster; dose 2; richiamo dal 28/02/2027',
    ].join('\n');
    assert.equal(deriveVaccinationCheckups(twoDosesSameDay).length, 2);

    const duplicateLines = [
        'Vaccinazione: herpes zoster; dose 1; lotto A; richiamo dal 28/02/2027',
        'Vaccinazione: herpes zoster; dose 1; lotto A; richiamo dal 28/02/2027',
    ].join('\n');
    assert.equal(deriveVaccinationCheckups(duplicateLines).length, 1);

    const edited = 'Vaccinazione: herpes zoster; dose 1; richiamo dal 15/03/2027';
    const derivedEdited = deriveVaccinationCheckups(edited);
    assert.equal(derivedEdited.length, 1);
    assert.equal(derivedEdited[0]?.followUpDate, '2027-03-15');
    assert.equal(deriveVaccinationCheckups('Visita senza vaccinazione.').length, 0);
});

test('gli identificativi dei richiami derivati sono UUID stabili, distinti dalla voce e validi per ripetizione', () => {
    const uuidSchema = z.string().uuid();
    const attempt = '6b0b8f4e-2f1f-4a0c-9d55-1f9a5c0f0a05';
    const first = derivedCheckupId(attempt, 0);
    const second = derivedCheckupId(attempt, 1);
    assert.equal(first, derivedCheckupId(attempt, 0));
    assert.notEqual(first, attempt);
    assert.notEqual(second, attempt);
    assert.notEqual(first, second);
    assert.equal(uuidSchema.safeParse(first).success, true);
    assert.equal(uuidSchema.safeParse(second).success, true);
});

test('la rettifica segnala solo quando cambia o toglie un richiamo preesistente', () => {
    const before = 'Visita.\nVaccinazione: herpes zoster; dose 1; lotto A1; richiamo dal 28/02/2027';
    const sameFollowUp = 'Visita aggiornata.\nVaccinazione: herpes zoster; dose 1; lotto B2; richiamo dal 28/02/2027';
    assert.equal(changedVaccinationFollowUps(before, sameFollowUp), null);

    const changedDate = 'Visita.\nVaccinazione: herpes zoster; dose 1; lotto A1; richiamo dal 15/03/2027';
    assert.equal(
        changedVaccinationFollowUps(before, changedDate),
        'Il richiamo in Oggi non cambia: herpes zoster dal 28/02/2027. Correggilo dai controlli della scheda.',
    );

    const removedLine = 'Visita senza vaccinazione.';
    assert.equal(
        changedVaccinationFollowUps(before, removedLine),
        'Il richiamo in Oggi non cambia: herpes zoster dal 28/02/2027. Correggilo dai controlli della scheda.',
    );
});

test('titolo, nota cifrata, data e controllo caratteri vietati seguono il formato stabilito', () => {
    assert.equal(vaccinationCheckupTitle('  herpes zoster  '), 'Richiamo vaccino: herpes zoster');
    assert.equal(vaccinationCheckupNote('2026-12-22T09:30:00.000Z', '1'), 'Dopo la dose 1 del 22/12/2026');
    assert.equal(vaccinationCheckupNote('2026-12-22T09:30:00.000Z'), 'Dopo la dose del 22/12/2026');
    const iso = vaccinationCheckupDateIso('2027-02-28');
    assert.match(iso, /^2027-02-28T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
    assert.throws(() => vaccinationCheckupDateIso('2027-02-31'));
    assert.equal(hasForbiddenVaccinationChar('herpes; zoster'), true);
    assert.equal(hasForbiddenVaccinationChar('linea\nnuova'), true);
    assert.equal(hasForbiddenVaccinationChar('deltoide sinistro'), false);
});
