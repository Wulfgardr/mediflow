import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { z } from 'zod';
import { sanitizeClinicalRichTextHtml } from './clinical-rich-text';
import {
    changedVaccinationFollowUps,
    derivedCheckupId,
    deriveVaccinationCheckups,
    draftVaccinations,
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
    const scanned = scanVaccinationLines(html);
    assert.equal(scanned.valid.length, 1);
    assert.equal(scanned.valid[0]?.record.vaccine, 'herpes zoster');
    assert.equal(scanned.valid[0]?.record.followUpDate, '2027-03-01');
    assert.equal(scanned.invalid.length, 1);
    assert.equal(scanned.invalid[0]?.line, 'Vaccinazione: antinfluenzale; campo ignoto');
    assert.equal(
        unreadableVaccinationMessage(scanned),
        'Riga della vaccinazione non riconosciuta («Vaccinazione: antinfluenzale; campo ignoto»): il richiamo non verrà creato.',
    );
    const long = `Vaccinazione: Prova; dopo ${'in ambulatorio '.repeat(10).trim()}`;
    assert.equal(
        unreadableVaccinationMessage(scanVaccinationLines(long)),
        `Riga della vaccinazione non riconosciuta («${long.slice(0, 80)}…»): il richiamo non verrà creato.`,
    );
    assert.equal(unreadableVaccinationMessage(scanVaccinationLines('Visita.')), null);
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
    assert.equal(deriveVaccinationCheckups(duplicateLines.replace('herpes zoster', 'Herpes Zoster')).length, 1);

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

test('la rettifica avvisa quando il testo aggiunge, cambia o toglie un richiamo, senza dichiarare la data in Oggi', () => {
    const warning = 'La rettifica non cambia i richiami in Oggi. Aggiornali in Follow-up.';
    const none = '<p>Visita senza vaccinazione.</p>';
    const first = '<p>Visita.</p><p>Vaccinazione: herpes zoster; dose 1; lotto A1; richiamo dal 28/02/2027</p>';
    const otherLot = first.replace('lotto A1', 'lotto A2');
    const moved = first.replace('28/02/2027', '15/03/2027');
    assert.equal(changedVaccinationFollowUps(first, otherLot), null);
    assert.equal(changedVaccinationFollowUps(none, 'Visita corretta.'), null);
    for (const [before, after] of [[first, moved], [moved, none], [none, first], [first, `${first}<p>Vaccinazione: dTpa; richiamo dal 01/04/2027</p>`]] as const) {
        assert.equal(changedVaccinationFollowUps(before, after), warning);
    }
});

test('la riga aggiunta dopo testo senza paragrafo resta una riga, nella pagina come nel contenuto registrato', () => {
    const line = '<p>Vaccinazione: Prova; dose 1; richiamo dal 01/03/2027</p>';
    for (const before of ['Visita.', 'Vaccinazione: Alfa', '<p>Visita.</p>', '<ul><li>Visita.</li></ul>', 'Visita.<br>', '<strong>Visita.</strong>']) {
        for (const content of [`${before}${line}`, sanitizeClinicalRichTextHtml(`${before}${line}`)]) {
            assert.deepEqual(deriveVaccinationCheckups(content).map(item => item.vaccine), ['Prova'], content);
        }
    }
    for (const tag of ['div', 'h1', 'h2', 'h3', 'blockquote']) {
        assert.deepEqual(deriveVaccinationCheckups(`Visita.<${tag}>Vaccinazione: Prova; richiamo dal 01/03/2027</${tag}>`).map(item => item.vaccine), ['Prova'], tag);
    }
});

test('la pagina e la registrazione leggono la stessa riga anche con parentesi angolari e testo barrato', () => {
    for (const content of [
        'Vaccinazione: Prova; dose 1; richiamo dal 01/03/2027 < 5 >',
        'Vaccinazione: Prova < 5 >; richiamo dal 01/03/2027',
        '<p>Vaccinazione: Prova &lt; 5 &gt;; richiamo dal 01/03/2027</p>',
        '<p>Vaccinazione: Prova<script>; richiamo dal 01/03/2027</script></p>',
    ]) {
        const stored = sanitizeClinicalRichTextHtml(content);
        assert.deepEqual(scanVaccinationLines(content), scanVaccinationLines(stored), content);
        assert.deepEqual(deriveVaccinationCheckups(content), deriveVaccinationCheckups(stored), content);
    }
    assert.equal(deriveVaccinationCheckups('Vaccinazione: Prova < 5 >; richiamo dal 01/03/2027')[0]?.vaccine, 'Prova < 5 >');
    for (const date of ['01/03/2027 < 5 >', '5/13/2027', '31/02/2027', '0/3/2027']) {
        assert.equal(scanVaccinationLines(`Vaccinazione: Prova; dose 1; richiamo dal ${date}`).invalid[0]?.reason, 'invalid_date', date);
    }
    assert.deepEqual(deriveVaccinationCheckups('<p><s>Vaccinazione: Prova; richiamo dal 01/03/2027</s></p>'), []);
    assert.deepEqual(deriveVaccinationCheckups('<p>Vaccinazione: Prova; richiamo dal <s>01/03/2027</s>02/03/2027</p>').map(item => item.followUpDate), ['2027-03-02']);
});

const read = (content: string) => ({
    shown: draftVaccinations(content).map(item => [item.vaccine, item.dose, item.followUpDate].filter(Boolean).join(' · ')),
    refused: scanVaccinationLines(content).invalid.length,
    created: deriveVaccinationCheckups(content).length,
});

test('ogni riga «Vaccinazione:» visibile mostra il richiamo, «Nessun richiamo» o un avviso', () => {
    for (const content of [
        'Nota<s>.<br></s>Vaccinazione: Alfa; richiamo dal 1/3/2027',
        'Nota</s><br>Vaccinazione: <u>Alfa</u>; richiamo dal 1/3/2027',
        '\u00b7\tVaccinazione: Alfa; richiamo dal 1/3/2027',
        '- [ ] Vaccinazione: Alfa; richiamo dal 1/3/2027',
        '[nota] ieri\nVaccinazione: Alfa; richiamo dal 1/3/2027',
        '\uf0b7\tVaccinazione: Alfa; richiamo dal 1/3/2027',
        '- Vaccinazione: Alfa; richiamo dal 1/3/2027',
        '<p>\u2022&nbsp;&nbsp;Vaccinazione: Alfa;\nrichiamo dal 1/3/2027</p>',
        '<ul><li>Uno<ul><li><em>Vaccinazione: Alfa; richiamo dal 1/3/2027</em></li></ul></li></ul>',
        '<p><s>Vaccinazione: Beta; richiamo dal 1/3/2027</p><p>Vaccinazione: Gamma; richiamo dal 1/3/2027</s></p><p>Vaccinazione: Alfa; richiamo dal 1/3/2027</p>',
        'Nota<blockquote><p></p></blockquote>Vaccinazione: Alfa; richiamo dal 1/3/2027',
    ]) assert.deepEqual(read(content), { shown: ['Alfa · 2027-03-01'], refused: 0, created: 1 }, content);
    for (const content of [
        'Vaccinazione: Alfa<br>Richiamo dal 2027-03-01',
        'Vaccinazione: Alfa\nRichiamo dal\n1/3/2027',
        '<p>Vaccinazione: Alfa</p><p>Richiamo dal</p><p>1/3/2027</p>',
        '<p>Vaccinazione: Alfa; <s>richiamo dal 1/3/2027</s></p>',
    ]) assert.deepEqual(read(content), content.includes('<s>') ? { shown: [], refused: 1, created: 0 } : { shown: ['Alfa'], refused: 0, created: 0 }, content);
    for (const content of [
        'Vaccinazione: Alfa; richiamo dal 1<s>0/4/2027<br>Nota </s>2/3/2027',
        'Vaccinazione: Alfa; dose 1, richiamo dal _1/3/2027_',
        '<p>Vaccinazione: Alfa; dose 1, richiamo dal <em>1/3/2027</em></p>',
        '<p>Vaccinazione: Alfa; dose 1, richiamo dal primo marzo 2027</p>',
        '<p>Vaccinazione: Alfa<strong>richiamo dal 1/3/2027</strong></p>',
        '**Vaccinazione: Alfa; richiamo dal 1/3/2027**',
        '~~Vaccinazione: Alfa; richiamo dal 1/3/2027~~',
        '**Vaccinazione**: Alfa; richiamo dal 1/3/2027',
        '_Vaccinazione_: Alfa; richiamo dal 1/3/2027',
        '- **Vacc**inazione: Alfa; richiamo dal 1/3/2027',
        '[Vaccinazione](/scheda): Alfa; richiamo dal 1/3/2027',
        '[Vaccinazione](/scheda_(adulti)): Alfa; richiamo dal 1/3/2027',
        '[Vaccinazione][1]: Alfa; richiamo dal 1/3/2027',
        'Vaccinazione: Alfa; dose [0,5 ml](/scheda); richiamo dal 1/3/2027',
        'Vaccinazione: [Alfa][1]; richiamo dal 1/3/2027',
        '<p>**Vaccinazione**: Alfa; richiamo dal 1/3/2027</p>',
        'Vaccinazione: richiamo dal 1/3/2027',
    ]) assert.deepEqual(read(content), { shown: [], refused: 1, created: 0 }, content);
});

test('la dose arriva nel richiamo come è scritta nel diario', () => {
    for (const line of ['<p>Vaccinazione: Alfa; dose 2*0,5 ml; richiamo dal 01/03/2027</p>', 'Vaccinazione: Alfa; dose 2*0,5 ml; richiamo dal 01/03/2027']) {
        assert.deepEqual(deriveVaccinationCheckups(line).map(item => item.dose), ['2*0,5 ml'], line);
    }
    assert.deepEqual(deriveVaccinationCheckups('<p>Vaccinazione: Alfa_B `x` ~1; dose **1**; richiamo dal 01/03/2027</p>').map(item => [item.vaccine, item.dose]), [['Alfa_B `x` ~1', '**1**']]);
    const age = '10 µg se <12 anni, 30 µg se >=12 anni';
    for (const line of [`Vaccinazione: Alfa; dose ${age}; richiamo dal 1/3/2027`, `<p>Vaccinazione: Alfa; dose ${age}; richiamo dal 1/3/2027</p>`]) {
        assert.deepEqual(deriveVaccinationCheckups(line).map(item => item.dose), [age], line);
    }
    assert.deepEqual(deriveVaccinationCheckups('<p>Vaccinazione: Alfa; dose [1]; richiamo dal 1/3/2027</p>').map(item => item.dose), ['[1]']);
    for (const mark of ['2*0,5*3 ml', '__1__', '`1`', '~~1~~', '_1_', '\\*1']) {
        assert.deepEqual(scanVaccinationLines(`Vaccinazione: Alfa; dose ${mark}; richiamo dal 01/03/2027`).invalid.map(item => item.reason), ['forbidden_char'], mark);
    }
});

test('fuori dalle righe «Vaccinazione:» il testo resta testo', () => {
    for (const content of [
        'Lo richiamo il 2/3/2027 per l’esito della biopsia.',
        'Richiamo dal 02 0000000 alle ore 13.',
        'Ha ricevuto un richiamo dal reparto. Richiamo dal 118 alle 10.',
        'Richiamo 1/2 del 2025 già fatto.',
        'Vaccinazione antinfluenzale già eseguita in farmacia.',
        'Oggi vaccinazione: Alfa; richiamo dal 1/3/2027',
        '<s><strong><s>X</s></strong>Vaccinazione: Alfa; richiamo dal 1/3/2027</s>',
        '<12 mesi -> Vaccinazione: Alfa; richiamo dal 1/3/2027',
        '<strike>Vaccinazione: Alfa; richiamo dal 1/3/2027</strike>',
    ]) assert.deepEqual(read(content), { shown: [], refused: 0, created: 0 }, content);
});

test('un richiamo scritto senza punto e virgola non diventa parte di un altro campo', () => {
    for (const line of ['Vaccinazione: Prova richiamo dal 1/3/2027', 'Vaccinazione: Prova; dose 1, richiamo dal 1/3/2027', 'Vaccinazione: Prova; sede deltoide Richiamo dal 1/3/2027']) {
        assert.deepEqual(scanVaccinationLines(line), { valid: [], invalid: [{ line, reason: 'invalid_field' }] });
    }
    for (const line of ['Vaccinazione: antinfluenzale, lotto A1', 'Vaccinazione: richiamo dTpa; dose richiamo', 'Vaccinazione: Alfa; dose richiamo 1/2; richiamo dal 1/3/2027']) assert.equal(scanVaccinationLines(line).valid.length, 1, line);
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
