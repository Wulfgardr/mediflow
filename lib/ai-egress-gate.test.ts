import { demoIdentifier, expandDemoIdentifiers } from './fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    isEgressGateOpen,
    isValidItalianTaxCodeChecksum,
    rehydrate,
} from './ai-egress-gate';
import { evaluateEgress } from './ai-egress-gate.test-support.ts';

test('redacts a checksum-valid codice fiscale and conservatively redacts an invalid candidate', () => {
    const valid = demoIdentifier(11);
    const invalid = demoIdentifier(10);
    const result = evaluateEgress({ text: `${valid} ${invalid}`, lane: 'clinical' });

    assert.equal(isValidItalianTaxCodeChecksum(valid), true);
    assert.equal(isValidItalianTaxCodeChecksum(invalid), false);
    assert.equal(result.redactedText, '{{CF_1}} {{CF_CANDIDATO_1}}');
    assert.deepEqual(result.entityCounts, { codice_fiscale: 1, codice_fiscale_candidate: 1 });
});

test('redacts multiple email addresses including PEC addresses', () => {
    const result = evaluateEgress({
        text: 'Scrivere a xdemo.zcase@example.invalid e segreteria@pec.example.invalid.',
        lane: 'clinical',
    });

    assert.equal(result.redactedText, 'Scrivere a {{EMAIL_1}} e {{EMAIL_2}}.');
    assert.equal(result.entityCounts.email, 2);
});

test('redacts Italian phone numbers with country prefixes', () => {
    const result = evaluateEgress({ text: 'Cellulare +39 300 000 0003, studio 00-0000-0004.', lane: 'clinical' });

    assert.equal(result.redactedText, 'Cellulare {{TELEFONO_1}}, studio {{TELEFONO_2}}.');
    assert.equal(result.entityCounts.phone, 2);
});

test('redacts NREs with a valid regional prefix and Italian TEAM identifiers', () => {
    const result = evaluateEgress({
        text: expandDemoIdentifiers('NRE NRE_TEST_000003, TEAM TEAM_TEST_0000000004.'),
        lane: 'clinical',
    });

    assert.equal(result.redactedText, 'NRE {{NRE_1}}, TEAM {{TEAM_1}}.');
    assert.deepEqual(result.entityCounts, { team: 1, nre: 1 });
});

test('redacts known patient names case-insensitively at word boundaries', () => {
    const result = evaluateEgress({
        text: 'Xdemo Zcase riferisce benessere; xdemozcase@example.invalid non e un nome separato.',
        lane: 'clinical',
        knownIdentifiers: { names: ['Xdemo Zcase'] },
    });

    assert.equal(result.redactedText, '{{PERSONA_1}} riferisce benessere; {{EMAIL_1}} non e un nome separato.');
    assert.equal(result.entityCounts.known_name, 1);
});

test('keeps clean text unchanged while the gate remains fail-closed', () => {
    const result = evaluateEgress({ text: 'Nessuna entita identificativa nel testo.', lane: 'clinical' });

    assert.equal(isEgressGateOpen(), false);
    assert.equal(result.status, 'closed_pending_redaction_lane');
    assert.equal(result.redactedText, 'Nessuna entita identificativa nel testo.');
    assert.deepEqual(result.entityCounts, {});
});

test('stays closed_pending_redaction_lane for every clinical lane until Layer 2 is promoted', () => {
    for (const lane of ['clinical', 'patient_insight', 'document_synthesis']) {
        assert.equal(
            evaluateEgress({ text: 'Contesto clinico sintetico.', lane }).status,
            'closed_pending_redaction_lane',
        );
    }
});

test('redacts labeled nosologico numbers and leaves bare digit runs alone', () => {
    const result = evaluateEgress({
        text: 'Ricovero N. nosologico: 12345678 in reparto; pratica 87654321 non etichettata.',
        lane: 'clinical',
    });

    assert.equal(
        result.redactedText,
        'Ricovero {{NOSOLOGICO_1}} in reparto; pratica 87654321 non etichettata.',
    );
    assert.equal(result.entityCounts.nosologico, 1);
});

test('handles adversarial email-shaped input in linear time without matching', () => {
    const adversarial = `a@${'a.'.repeat(150_000)}1`;
    const start = process.hrtime.bigint();
    const result = evaluateEgress({ text: adversarial, lane: 'clinical' });
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;

    assert.ok(elapsedMs < 2000, `evaluateEgress ha impiegato ${Math.round(elapsedMs)}ms su input avversariale`);
    assert.equal(result.entityCounts.email ?? 0, 0);
    assert.equal(result.status, 'closed_pending_redaction_lane');
});

test('rehydrates the exact local payload after deterministic tokenization', () => {
    const text = 'Xdemo Zcase, nato il 01/02/1980, email xdemo@example.invalid.';
    const result = evaluateEgress({
        text,
        lane: 'clinical',
        knownIdentifiers: { names: ['Xdemo Zcase'] },
    });

    assert.ok(result.redactedText);
    assert.ok(result.rehydrationMap);
    assert.equal(rehydrate(result.redactedText, result.rehydrationMap), text);
});

test('overlapping known values cannot leave fragments of a longer address or email on the wire', () => {
    const text = 'Recapito qax@example.invalid, domicilio Via Qax Sintetica 14.';
    const prepared = evaluateEgress({ text, lane: 'clinical', knownIdentifiers: {
        identifiers: ['qax', 'Via Qax Sintetica 14'],
    } });
    assert.doesNotMatch(prepared.redactedText!, /example|Sintetica|14/iu);
    assert.equal(rehydrate(prepared.redactedText!, prepared.rehydrationMap!), text);
});

test('layer one restores each original spelling and literal replacement characters', () => {
    const text = 'Qax QAX A$&B';
    const prepared = evaluateEgress({ text, lane: 'clinical', knownIdentifiers: { names: ['Qax', 'A$&B'] } });
    assert.equal(rehydrate(prepared.redactedText!, prepared.rehydrationMap!), text);
});

test('an ISO date is redacted like a day/month/year date, also when a time follows it', () => {
    const text = 'Visita 2026-02-08 alle 10, esame 2026-02-09T08:00, referto 2026/02/10, codice 12026-02-0899, misto 2026/02-11.';
    const prepared = evaluateEgress({ text, lane: 'clinical' });
    assert.equal(prepared.redactedText, 'Visita {{DATA_NASCITA_1}} alle 10, esame {{DATA_NASCITA_2}}T08:00, referto {{DATA_NASCITA_3}}, codice 12026-02-0899, misto 2026/02-11.');
    assert.equal(rehydrate(prepared.redactedText!, prepared.rehydrationMap!), text);
});

test('a tax code written with spaces, dashes, line wraps or OCR letters never crosses the layer one gate', () => {
    const valid = demoIdentifier(11);
    const parts = [valid.slice(0, 6), valid.slice(6, 11), valid.slice(11)];
    const variants = [
        parts.join(' '), parts.join('-'), valid.slice(0, 11) + '\n' + valid.slice(11),
        valid.slice(0, 9) + 'I' + valid.slice(10), valid.toLowerCase(),
    ];
    for (const variant of variants) {
        const result = evaluateEgress({ text: `Paziente ${variant} in carico.`, lane: 'clinical' });
        assert.equal(result.redactedText!.replace(/\{\{CF(?:_CANDIDATO)?_1\}\}/u, 'CF'), 'Paziente CF in carico.', variant);
        assert.equal((result.entityCounts.codice_fiscale ?? 0) + (result.entityCounts.codice_fiscale_candidate ?? 0), 1, variant);
        assert.equal(rehydrate(result.redactedText!, result.rehydrationMap!), `Paziente ${variant} in carico.`);
    }
    assert.equal(evaluateEgress({ text: valid, lane: 'clinical' }).entityCounts.codice_fiscale, 1);
    assert.deepEqual(evaluateEgress({ text: 'PAZIENTE RICOVERATO IN REPARTO', lane: 'clinical' }).entityCounts, {});
});

test('STP with a space, international phones and document file names are identifiers for the gate', () => {
    const result = evaluateEgress({
        text: `Codice ${demoIdentifier(169).replace('STP', 'STP ')}, recapito +44 20 7946 0958, allegato referto_cardiologia_2025.pdf e scan.jpeg.`,
        lane: 'clinical',
    });
    assert.equal(result.redactedText, 'Codice {{PATIENT_IDENTIFIER_1}}, recapito {{TELEFONO_1}}, allegato {{DOCUMENTO_1}} e {{DOCUMENTO_2}}.');
    assert.deepEqual(result.entityCounts, { patient_identifier: 1, phone: 1, document_name: 2 });
    assert.deepEqual(evaluateEgress({ text: 'Pressione 120/80, peso 72.5 kg, glicemia 110 mg/dl.', lane: 'clinical' }).entityCounts, {});
});

test('known names match with apostrophes, accents, missing accents and inverted order', () => {
    const known = { names: ["Xalphà D'Zalias"] };
    for (const text of ["Xalphà D'Zalias riferisce benessere.", 'Xalpha D’Zalias riferisce benessere.', "D'Zalias Xalphà riferisce benessere.",
        'XALPHA D ZALIAS riferisce benessere.']) {
        const result = evaluateEgress({ text, lane: 'clinical', knownIdentifiers: known });
        assert.equal(result.redactedText, '{{PERSONA_1}} riferisce benessere.', text);
        assert.equal(rehydrate(result.redactedText!, result.rehydrationMap!), text);
    }
    const partial = evaluateEgress({ text: 'Zalias custode e Xalpho non sono il paziente.', lane: 'clinical', knownIdentifiers: known });
    assert.deepEqual(partial.entityCounts, {});
});

test('unicode format chars, homoglyphs and spaced dates cannot bypass layer one, while AIC and generic domestic phrases stay clinical', () => {
    const hidden = demoIdentifier(11).replace(/^(.{6})/u, '$1\u200B\u200B\u200B');
    const cfZwsp = evaluateEgress({ text: `Paziente ${hidden}.`, lane: 'clinical' });
    assert.equal(cfZwsp.entityCounts.codice_fiscale, 1);
    assert.equal(rehydrate(cfZwsp.redactedText!, cfZwsp.rehydrationMap!), `Paziente ${hidden}.`);

    const cfCyrillic = evaluateEgress({ text: `Paziente ${demoIdentifier(11).replace('X', '\u0425')}.`, lane: 'clinical' });
    assert.equal(cfCyrillic.entityCounts.codice_fiscale, 1);

    const spacedDates = evaluateEgress({ text: 'Nato 17\u200B/03/1948 e 17 / 03 / 1948.', lane: 'clinical' });
    assert.equal(spacedDates.entityCounts.birth_date, 2);

    const obfuscatedNames = evaluateEgress({ text: 'Xde\u200Bmo Zcase e Ｘｄｅｍｏ Zcase.', lane: 'clinical', knownIdentifiers: { names: ['Xdemo Zcase'] } });
    assert.equal(obfuscatedNames.entityCounts.known_name, 2);

    const clinicalSafe = evaluateEgress({ text: 'AIC 034437016, Codice referto 00000000019. Vive a casa.', lane: 'clinical' });
    assert.deepEqual(clinicalSafe.entityCounts, {});
    assert.equal(clinicalSafe.redactedText, 'AIC 034437016, Codice referto 00000000019. Vive a casa.');
});
