import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { dictatedCheckup } from './dictated-checkup.ts';

const visitDate = '2026-12-25';
type Said = { source?: string; quote: string; title: string; date: string; extra?: Record<string, string>; spoken?: boolean; visit?: string };
function accepted({ quote, source = quote, title, date, extra = {}, spoken = true, visit = visitDate }: Said) {
    const start = source.indexOf(quote);
    assert.ok(start >= 0, quote);
    return dictatedCheckup({ title, date, ...extra }, source, start, start + quote.length, visit, spoken);
}

for (const [quote, title, date] of [
    ['Prenotata cardiologia il 15 gennaio.', 'Cardiologia', '2027-01-15'],
    ['Cardiologia il 15 gennaio del 2029.', 'Cardiologia', '2029-01-15'],
    ['Controllo cardiologico il 15 gennaio 2029 in ospedale.', 'controllo cardiologico', '2029-01-15'],
    ['Prossimo controllo oculistico il 1° marzo.', 'Controllo oculistico', '2027-03-01'],
    ['Piano: visita di controllo il primo febbraio alle ore 10.30', 'visita di controllo', '2027-02-01'],
    ['Controllo del diabete fissato per il 15/01/27.', 'Controllo del diabete', '2027-01-15'],
    ['Visita dermatologica\nil 09/11/2027.', 'Visita dermatologica', '2027-11-09'],
    ['Ha controllo urologico il 25 dicembre.', 'controllo urologico', '2026-12-25'],
    ['Ecografia il 8/4.', 'Ecografia', '2027-04-08'],
] as const) test('controllo futuro accettato con la data detta: ' + quote.replace('\n', ' / '), () => {
    assert.equal(accepted({ quote, title, date }), true);
    for (const other of ['2027-01-16', '2028-01-15', '2027-1-15', '15 gennaio', '']) assert.equal(accepted({ quote, title, date: other }), false, other);
    assert.equal(accepted({ quote, title, date, extra: { note: 'altro' } }), false);
    for (const other of ['il', '15 gennaio', 'Visita ortopedica', '']) assert.equal(accepted({ quote, title: other, date }), false, other);
});

for (const [source, title, date, quote] of [
    ['Cardiologia il 15 gennaio del 2029.', 'Cardiologia', '2027-01-15'],
    ['Controllo cardiologico il 15 gennaio 2029 in ospedale.', 'Controllo cardiologico', '2027-01-15', 'Controllo cardiologico il 15 gennaio'],
    ['Controllo cardiologico il 15 gennaio 2029 in ospedale.', 'Controllo cardiologico', '2029-01-15', 'Controllo cardiologico il 15 gennaio'],
    ['Controllo cardiologico il 15 gennaio\n2029.', 'Controllo cardiologico', '2027-01-15', 'Controllo cardiologico il 15 gennaio'],
    ['Controllo cardiologico il 15 gennaio dell\'anno scorso.', 'Controllo cardiologico', '2027-01-15'],
    ['Controllo cardiologico il 15 gennaio dell\'anno scorso.', 'Controllo cardiologico', '2027-01-15', 'Controllo cardiologico il 15 gennaio'],
    ['Controllo cardiologico il 15 gennaio. Del 2029.', 'Controllo cardiologico', '2027-01-15', 'Controllo cardiologico il 15 gennaio.'],
    ['Ha fatto la visita cardiologica il 10 dicembre, nella norma.', 'visita cardiologica', '2027-12-10'],
    ['Ha fatto la visita cardiologica il 15 gennaio.', 'visita cardiologica', '2027-01-15'],
    ['Ha fatto la visita cardiologica il 15 gennaio.', 'visita cardiologica', '2027-01-15', 'visita cardiologica il 15 gennaio.'],
    ['Visita cardiologica il 10 dicembre.', 'Visita cardiologica', '2027-12-10'],
    ['Visita cardiologica effettuata il 15 gennaio.', 'Visita cardiologica effettuata', '2027-01-15'],
    ['Visita cardiologica il 15 gennaio. Già eseguita.', 'Visita cardiologica', '2027-01-15', 'Visita cardiologica il 15 gennaio.'],
    ['Ultimo controllo cardiologico il 15 novembre.', 'controllo cardiologico', '2027-11-15'],
    ['Ultimo controllo cardiologico il 15 gennaio.', 'controllo cardiologico', '2027-01-15'],
    ['Disdetto il controllo oculistico del 15 marzo.', 'controllo oculistico', '2027-03-15'],
    ['Controllo oculistico il 15 marzo. Lo ha disdetto ieri.', 'Controllo oculistico', '2027-03-15', 'Controllo oculistico il 15 marzo.'],
    ['Controllo cardiologico il 15 marzo annullato.', 'Controllo cardiologico', '2027-03-15'],
    ['Controllo cardiologico il 15 marzo. Annullato.', 'Controllo cardiologico', '2027-03-15', 'Controllo cardiologico il 15 marzo.'],
    ['Controllo cardiologico il 15 marzo. No, il 16.', 'Controllo cardiologico', '2027-03-15', 'Controllo cardiologico il 15 marzo.'],
    ['Controllo cardiologico il 15 marzo. Non è confermato.', 'Controllo cardiologico', '2027-03-15', 'Controllo cardiologico il 15 marzo.'],
    ['Controllo cardiologico il 15 marzo?', 'Controllo cardiologico', '2027-03-15'],
    ['Controllo cardiologico il 15 o il 16 gennaio.', 'Controllo cardiologico', '2027-01-16'],
    ['Controllo cardiologico il 15/16 gennaio.', 'Controllo cardiologico', '2027-01-16'],
    ['Controllo cardiologico il 3-4.', 'Controllo cardiologico', '2027-04-03'],
    ['Diabetologia il 3 aprile e reumatologia il 4 maggio.', 'reumatologia', '2027-05-04'],
    ['Nato il 15 gennaio. Controllo cardiologico.', 'Controllo cardiologico', '2027-01-15'],
    ['Esami il 20 marzo, poi controllo cardiologico.', 'controllo cardiologico', '2027-03-20'],
    ['La vicina di casa ha visita oculistica il 15 gennaio.', 'visita oculistica', '2027-01-15'],
    ['La madre sta male. Ha controllo geriatrico il 15 gennaio.', 'controllo geriatrico', '2027-01-15', 'Ha controllo geriatrico il 15 gennaio.'],
    ['Non serve controllo urologico il 15 gennaio.', 'controllo urologico', '2027-01-15'],
    ['Visite non confermate:\nControllo urologico il 15 gennaio.', 'Controllo urologico', '2027-01-15', 'Controllo urologico il 15 gennaio.'],
    ['Visita neurologica il 10 marzo 2020.', 'Visita neurologica', '2020-03-10'],
    ['Visita neurologica il 31 febbraio.', 'Visita neurologica', '2027-02-31'],
    ['Controllo pneumologico fra tre mesi.', 'Controllo pneumologico', '2027-03-25'],
] as const) test('controllo che resta nella nota: ' + source.replace('\n', ' / ') + ' [' + (quote ?? source).length + '] ' + date, () => {
    assert.equal(accepted({ source, quote: quote ?? source, title, date }), false);
});

test('senza anno vale solo la ricorrenza entro sei mesi dalla visita dettata', () => {
    const said = { quote: 'Visita cardiologica il 26 giugno.', title: 'Visita cardiologica', date: '2027-06-26' };
    assert.equal(accepted({ ...said, visit: '2026-12-25' }), true);
    assert.equal(accepted({ ...said, visit: '2026-12-24' }), false);
    assert.equal(accepted({ ...said, visit: '2026-12-25', spoken: false }), false);
    assert.equal(accepted({ quote: 'Visita cardiologica il 26 giugno 2028.', title: 'Visita cardiologica', date: '2028-06-26', spoken: false }), true);
});

test('un titolo più lungo del deposito resta nella nota', () => {
    const quote = 'Controllo cardiologico il 15 gennaio.', date = '2027-01-15';
    assert.equal(accepted({ quote, title: 'Controllo' + ' '.repeat(234) + 'cardiologico', date }), true);
    assert.equal(accepted({ quote, title: 'Controllo' + ' '.repeat(236) + 'cardiologico', date }), false);
});

test('la frase si riconosce dopo il dettato e dopo una correzione', () => {
    const quote = 'Controllo cardiologico il 15 gennaio.', said = { quote, title: 'Controllo cardiologico', date: '2027-01-15' };
    assert.equal(accepted({ ...said, source: 'Visita sintetica. ' + quote + ' Assume ramipril 5 mg.' }), true);
    assert.equal(accepted({ ...said, source: 'Visita sintetica\n\nCorrezione dettata dal medico (2026-12-25T10:00:00+01:00)\n' + quote }), true);
    assert.equal(accepted({ ...said, source: 'Visite passate\n' + quote }), false);
});

test('il controllo del kit rilegge il PDF, chiede l’anno ai referti e nomina la voce rifiutata', () => {
    const cf = 'CF_TEST_00000001', head = `Codice fiscale paziente: ${cf}\nData visita: ${visitDate}\n\n`;
    const verify = (fileName: string, transcript: string, printed: string, date: string) => {
        const note = head + 'S: Motivo sintetico.', files = [note, head + printed].map(text => ({ text, sha256: createHash('sha256').update(text).digest('hex') }));
        const sources = files.map(({ sha256 }, index) => ({ sha256, fileName: index ? fileName : 'nota-visita.pdf', patient: { taxCode: cf }, documentDate: visitDate,
            facts: index ? [{ kind: 'checkup', values: { title: 'Controllo cardiologico', date }, quote: transcript }] : [], coverage: { pages: 1, complete: true } }));
        const run = spawnSync(process.execPath, ['scripts/run-strip-types.mjs', 'plugins/mediflow-ambulatorio/verify.mjs'],
            { input: JSON.stringify({ cf, extraction: { schema: 'mediflow.dossier_prepared_extraction.v1', sources }, files, physicianCodes: [], transcript }), encoding: 'utf8' });
        const { verified, motivi } = JSON.parse(run.stdout);
        return [run.status, verified, motivi];
    };
    const spoken = 'Controllo cardiologico il 15 gennaio.', dated = 'Controllo cardiologico il 15 gennaio 2027.', kept = [1, 0, ['CONTROLLO_SOLO_IN_NOTA: Controllo cardiologico']];
    const dictation = 'trascrizione-visita.pdf', letter = 'a'.repeat(64) + '.pdf';
    assert.deepEqual(verify(dictation, spoken, spoken, '2027-01-15'), [0, 1, []]);
    assert.deepEqual(verify(dictation, spoken, 'Testo illeggibile.', '2027-01-15'), kept);
    assert.deepEqual(verify(letter, dated, 'Referto. ' + dated, '2027-01-15'), [0, 1, []]);
    assert.deepEqual(verify(letter, spoken, 'Referto. ' + spoken, '2027-01-15'), kept);
});
