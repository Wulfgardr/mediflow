import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDocumentInput } from './document-input-normalization';

test('normalizeDocumentInput extracts tolerant narrative from partial CDA sections', () => {
    const result = normalizeDocumentInput(`
        <ClinicalDocument>
          <component>
            <structuredBody>
              <component>
                <section>
                  <title>Diagnosi alla dimissione</title>
                  <text>
                    <paragraph>Frattura pertrocanterica femore sinistro</paragraph>
                    <paragraph>ICD-9 820.8</paragraph>
                  </text>
                </section>
              </component>
              <component>
                <section>
                  <title>Terapia domiciliare</title>
                  <text>
                    <list>
                      <item>Paracetamolo 1000 mg al bisogno</item>
                    </list>
                  </text>
                </section>
              </component>
            </structuredBody>
          </component>
        </ClinicalDocument>
    `);

    assert.equal(result.sourceKind, 'xml');
    assert.deepEqual(result.sections.map(section => section.heading), [
        'Diagnosi alla dimissione',
        'Terapia domiciliare',
    ]);
    assert.match(result.normalizedText, /Diagnosi alla dimissione:/);
    assert.match(result.normalizedText, /ICD-9 820\.8/);
    assert.match(result.normalizedText, /Paracetamolo 1000 mg al bisogno/);
});

test('normalizeDocumentInput rescues noisy OCR-like text into sections', () => {
    const result = normalizeDocumentInput([
        'VERBALE DI DIMISSIONE  ANAMNESI remota: ipertensione arteriosa.',
        'TERAPIA domiciliare: Paracetamolo 1000 mg al bisogno.',
        'ALLERGIE: assenza di reazioni note.',
        'Controllo ortopedico il 03/04/2026.',
    ].join('  '), { sourceKind: 'ocr' });

    assert.equal(result.sourceKind, 'ocr');
    assert.match(result.normalizedText, /anamnesi remota:/i);
    assert.match(result.normalizedText, /terapia domiciliare:/i);
    assert.match(result.normalizedText, /allergie:/i);
});

test('un’entità XML fuori intervallo non interrompe la lettura del documento', () => {
    const read = (entity: string) => normalizeDocumentInput(`<section><title>Diagnosi</title><text>Testo ${entity} sintetico</text></section>`, { sourceKind: 'xml' }).normalizedText;
    for (const entity of ['&#1114112;', '&#x110000;', '&#99999999999;']) assert.match(read(entity), /Testo\s+sintetico/u);
    for (const entity of ['&#0;', '&#x0;', '&#X000;', '&#xD800;', '&#XDFFF;', '&#55296;', '&#57343;']) assert.equal(read(entity), 'Diagnosi:\nTesto  sintetico', entity);
    for (const entity of ['&#E8;', '&#1F;', '&#x;', '&#;']) assert.equal(read(entity), `Diagnosi:\nTesto ${entity} sintetico`);
    for (const [entity, char] of [['&#XE8;', 'è'], ['&#xe8;', 'è'], ['&#X1F600;', '😀'], ['&#xD7FF;', '\uD7FF'], ['&#xE000;', '\uE000']]) assert.equal(read(entity!), `Diagnosi:\nTesto ${char} sintetico`);
    assert.match(read('&#232;'), /Testo è sintetico/u);
    assert.match(read('&#xE8;'), /Testo è sintetico/u);
});
