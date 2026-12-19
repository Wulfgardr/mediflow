// Pin a timezone ahead of UTC before importing so date parsing is exercised under the
// conditions where local-time parsing would shift birth dates to the previous day.
process.env.TZ = 'Europe/Rome';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parsePatientData } from './pdf-service';

test('pdf-service has no retired OCR execution or rendering fallback', () => {
    const source = fs.readFileSync(new URL('./pdf-service.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\/api\/ocr\/extract|\bcallOcr\b|\brenderPdfToImages\b|\bfileToBase64\b|DeepSeek|Apple Vision/u);
});

test('parsePatientData extracts name and birth date from signature-style discharge text', () => {
    const parsed = parsePatientData('Sig. Pasquale Milone, nato il 23/02/1932.\nLettera di dimissione');

    assert.equal(parsed.firstName, 'Pasquale');
    assert.equal(parsed.lastName, 'Milone');
    assert.equal(parsed.birthDate?.toISOString().slice(0, 10), '1932-02-23');
});

test('parsePatientData keeps an unqualified patient identity unsplit and extracts clinical fields', () => {
    const parsed = parsePatientData([
        'Piano Terapeutico',
        'Paziente: ROSSI MARIA',
        'Data di nascita: 17.12.1994',
        'Codice Fiscale: RSSMRA94T57A271J',
        'Indirizzo: VIA TEST 25 MILANO',
        'Diagnosi e motivazione clinica della scelta del farmaco',
        'Trapianto di polmone',
        'Farmaco prescritto',
        'CELLCEPT',
        'Posologia',
        '500 mg x2',
    ].join('\n'));

    assert.equal(parsed.firstName, undefined);
    assert.equal(parsed.lastName, undefined);
    assert.equal(parsed.taxCode, 'RSSMRA94T57A271J');
    assert.equal(parsed.birthDate?.toISOString().slice(0, 10), '1994-12-17');
    assert.equal(parsed.address, 'VIA TEST 25 MILANO');
    assert.match(parsed.notes || '', /Trapianto di polmone/i);
    assert.doesNotMatch(parsed.notes || '', /CELLCEPT/i);
});

test('parsePatientData accepts standard and omocodia tax codes without matching adjacent tokens', () => {
    assert.equal(
        parsePatientData('Codice Fiscale: RSSMRA94T57A271J').taxCode,
        'RSSMRA94T57A271J',
    );
    assert.equal(
        parsePatientData('Codice Fiscale: RSSMRA94T57A27MJ').taxCode,
        'RSSMRA94T57A27MJ',
    );
    assert.equal(
        parsePatientData('Identificativo: XRSSMRA94T57A271JY').taxCode,
        undefined,
    );
    assert.equal(
        parsePatientData('Codice Fiscale: RSSMRAA4T57A271J').taxCode,
        undefined,
    );
});

test('parsePatientData rejects tax codes embedded in Unicode letter or number tokens', () => {
    for (const token of [
        'ÀRSSMRA94T57A271J',
        'RSSMRA94T57A271Jè',
        '١RSSMRA94T57A271J',
        'RSSMRA94T57A271Jα',
    ]) {
        assert.equal(parsePatientData(token).taxCode, undefined);
    }
});

test('parsePatientData rejects Unicode case-folded characters in tax code bodies', () => {
    assert.equal(parsePatientData('KSSMRA94T57A271J').taxCode, undefined);
    assert.equal(parsePatientData('RſSMRA94T57A271J').taxCode, undefined);
});

test('parsePatientData validates calendar birth dates, including leap years', () => {
    assert.equal(
        parsePatientData('Nata il 29/02/2024').birthDate?.toISOString().slice(0, 10),
        '2024-02-29',
    );
    assert.equal(parsePatientData('Nato il 31/04/1990').birthDate, undefined);
    assert.equal(parsePatientData('Nata il 29/02/2023').birthDate, undefined);
});

test('parsePatientData recognizes birthplace dates without promoting partial or unanchored dates', () => {
    assert.equal(
        parsePatientData('Mario Rossi, nato a Milano il 23/02/1932').birthDate?.toISOString().slice(0, 10),
        '1932-02-23',
    );
    assert.equal(
        parsePatientData('nata a L’Aquila il 29-2-2024').birthDate?.toISOString().slice(0, 10),
        '2024-02-29',
    );
    assert.equal(parsePatientData('nata a Milano il referto è stato emesso il 05/03/2024').birthDate, undefined);
    assert.equal(parsePatientData('nata a Milano il il 05/03/2024').birthDate, undefined);
    assert.equal(parsePatientData('nata a Milano il controllo è avvenuto il 05/03/2024').birthDate, undefined);
    assert.equal(parsePatientData('La paziente e rinata il 12/03/1990').birthDate, undefined);
    assert.equal(parsePatientData('nata12/03/1990').birthDate, undefined);
    assert.equal(parsePatientData('Referto del 05/03/2024').birthDate, undefined);
});

test('parsePatientData does not guess name order from a generic patient label', () => {
    const parsed = parsePatientData('Paziente: Mario Rossi\nData di nascita: 01/02/1970');

    assert.equal(parsed.firstName, undefined);
    assert.equal(parsed.lastName, undefined);
});

test('parsePatientData leaves birth date empty instead of promoting unanchored document dates', () => {
    const parsed = parsePatientData('Referto ambulatoriale del 05/03/2024\nPaziente: Mario Rossi\nDiagnosi: controllo di routine');

    assert.equal(parsed.birthDate, undefined);
});

test('parsePatientData parses single-digit birth dates as UTC without timezone day shift', () => {
    const parsed = parsePatientData('Sig. Mario Rossi, nato il 1/2/1970.\nLettera di dimissione');

    assert.equal(parsed.birthDate?.toISOString().slice(0, 10), '1970-02-01');
});

test('pdf import parses explicit surname-first hospital identity labels', () => {
    const parsed = parsePatientData([
        'Cognome/Nome: ROSSI MARIA nata il 17/02/1958',
        'Codice fiscale RSSMRA58B57F205X',
        'Diagnosi: fibrillazione atriale persistente',
    ].join('\n'));

    assert.equal(parsed.firstName, 'MARIA');
    assert.equal(parsed.lastName, 'ROSSI');
    assert.equal(parsed.taxCode, 'RSSMRA58B57F205X');
    assert.equal(parsed.birthDate?.toISOString().slice(0, 10), '1958-02-17');
});

for (const label of ['Paziente', 'Assistito']) for (const name of ['Rossi Mario', 'Mario Rossi', 'ROSSI MARIO', 'Mario De Rossi']) {
    test(`unqualified identity ${label}: ${name} requires field review`, () => {
        const parsed = parsePatientData(`${label}: ${name}`);
        assert.equal(parsed.firstName, undefined);
        assert.equal(parsed.lastName, undefined);
    });
}
test('explicit name order remains available for review', () => {
    for (const text of ['Cognome e nome: Rossi Mario', 'Nome e cognome: Mario Rossi', 'Nome: Mario\nCognome: Rossi']) {
        const parsed = parsePatientData(text);
        assert.equal(parsed.firstName, 'Mario');
        assert.equal(parsed.lastName, 'Rossi');
    }
});
