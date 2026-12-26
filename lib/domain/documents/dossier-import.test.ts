import { demoIdentifier, expandDemoIdentifiers } from '../../fixtures/demo-identifiers.mjs';
import test from 'node:test';
import { dossierStepId, type DossierStepMap } from './dossier-step-map';
import assert from 'node:assert/strict';
import { classifyObservationRange, measuredNumber } from '../../observation-range';

import {
    DOSSIER_SCHEMA_VERSION, DossierArtifactConflictError, buildDossierReceipt, classifyDossierSource, collectDossierTaxCodes, currentPresence,
    dossierFactBlockers, dossierResidualSegments, evaluateDossierCoverage, evaluateDossierGroupIdentity, extractDossierCandidates, findExplicitDocumentDate,
    readDossierRecord, reconcileDossierFacts, resolveDossierText, splitDossierUnits, writeDossierRecordIntoSnapshot,
    type DossierFact, type DossierRecord,
} from './dossier-import';
import { parseDocumentParseEvidenceArtifactSnapshot } from './document-parse-evidence-artifact';
import { buildDocumentEvidenceBackfillPlan } from './document-evidence-backfill';
import { isValidItalianTaxCodeChecksum } from './document-identity-resolution';
import { loincLabTableCode, readLoincLabTable } from '../../../scripts/loinc-lab-table';

// Codici fiscali sintetici con carattere di controllo valido, calcolati per questo test.
const CF_A = demoIdentifier(7);
const CF_B = demoIdentifier(11);
const enc = new TextEncoder();
const empty = new Set<string>();

test('fixture tax codes are checksum-valid synthetic values', () => {
    assert.equal(isValidItalianTaxCodeChecksum(CF_A), true);
    assert.equal(isValidItalianTaxCodeChecksum(CF_B), true);
});

test('classification identifies p7m, archives and e-mail as preserved-only, PDFs by magic bytes', () => {
    const pdf = classifyDossierSource({ name: 'referto.bin', size: 10, head: enc.encode('%PDF-1.7') });
    assert.deepEqual([pdf.kind, pdf.extractable], ['pdf', true]);
    const p7m = classifyDossierSource({ name: 'referto.pdf.p7m', size: 10, head: new Uint8Array([0x30, 0x80]) });
    assert.deepEqual([p7m.kind, p7m.extractable], ['signed_p7m', false]);
    const zip = classifyDossierSource({ name: 'pacchetto.zip', size: 10, head: new Uint8Array([0x50, 0x4b, 0x03, 0x04]) });
    assert.deepEqual([zip.kind, zip.extractable], ['archive', false]);
    const docx = classifyDossierSource({ name: 'lettera.docx', size: 10, head: new Uint8Array([0x50, 0x4b, 0x03, 0x04]) });
    assert.deepEqual([docx.kind, docx.extractable], ['office', true]);
    assert.equal(classifyDossierSource({ name: 'vuoto.pdf', size: 0, head: new Uint8Array() }).kind, 'empty');
    assert.equal(classifyDossierSource({ name: 'x.eml', size: 3, head: enc.encode('Fro') }).extractable, false);
});

test('D05: TXT and text/plain never promise extraction, including invalid UTF-8 and disguised binary', () => {
    for (const [name, declaredType, head] of [
        ['fonte.TXT', '', enc.encode('Solo testo sintetico')],
        ['senza-estensione', 'Text/Plain; charset=utf-8', enc.encode('Solo testo sintetico')],
        ['binario.txt', 'text/plain', new Uint8Array([0, 1, 0xff, 2])],
        ['invalido.txt', '', new Uint8Array([0xc3, 0x28])],
    ] as const) {
        const classification = classifyDossierSource({ name, declaredType, size: head.length, head });
        assert.equal(classification.extractable, false, name);
        assert.equal(classification.kind, 'text');
        assert.match(classification.reason, /TXT non ammesso.*PDF.*immagine.*Office/u);
    }
    // La firma effettiva continua a riconoscere i formati già supportati.
    assert.equal(classifyDossierSource({ name: 'referto.txt', declaredType: 'text/plain', size: 10, head: enc.encode('%PDF-1.7') }).kind, 'pdf');
    assert.equal(classifyDossierSource({ name: 'immagine.png', size: 10, head: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }).extractable, true);
});

test('page units come only from sequential OCR markers; otherwise one document unit', () => {
    const text = '## Pagina 1\n\nuno\n\n---\n\n## Pagina 2\n\ndue';
    const pages = splitDossierUnits(text, 2);
    assert.equal(pages.unitBasis, 'pages');
    assert.equal(pages.units.length, 2);
    assert.match(text.slice(pages.units[1].start, pages.units[1].end), /due/u);
    assert.equal(splitDossierUnits(text, 3).unitBasis, 'document');
    assert.equal(splitDossierUnits('solo testo', null).units[0].kind, 'document');
});

test('identity: mixed codes block, discordant link blocks, absence requires confirmation, homonyms resolve only by code', () => {
    const patients = [{ id: 'pa', taxCode: CF_A }, { id: 'pb', taxCode: CF_B }];
    const doc = (code: string) => ({ taxCodes: collectDossierTaxCodes(`Paziente: Xdemo Zcase\nCodice fiscale paziente: ${code}`) });
    assert.equal(evaluateDossierGroupIdentity([doc(CF_A), doc(CF_B)], patients).status, 'mixed');
    assert.equal(evaluateDossierGroupIdentity([doc(CF_A), doc(CF_B)], patients).blocking, true);
    const mixedDocument = { taxCodes: collectDossierTaxCodes(`Paziente CF ${CF_A}\nAssistito codice fiscale ${CF_B}`) };
    assert.equal(evaluateDossierGroupIdentity([mixedDocument], patients).blocking, true);
    const suggested = evaluateDossierGroupIdentity([doc(CF_B)], patients);
    assert.deepEqual([suggested.status, suggested.candidatePatientIds, suggested.confirmationRequired], ['suggested', ['pb'], true]);
    const discordant = evaluateDossierGroupIdentity([doc(CF_B)], patients, 'pa');
    assert.deepEqual([discordant.status, discordant.blocking], ['discordant', true]);
    const none = evaluateDossierGroupIdentity([{ taxCodes: [] }], patients, 'pa');
    assert.deepEqual([none.status, none.blocking, none.confirmationRequired], ['no_document_cf', false, true]);
});

test('document date: only labeled text dates or file-name hint, never a birth date or today', () => {
    assert.deepEqual(findExplicitDocumentDate('Data di nascita: 01/01/1950\nData referto: 12/03/2025', 'x.pdf'), { date: '2025-03-12', source: 'text' });
    assert.equal(findExplicitDocumentDate('Data di nascita: 01/01/1950', 'x.pdf'), null);
    assert.deepEqual(findExplicitDocumentDate('nessuna data', '2024-05-02__laboratorio__x.pdf'), { date: '2024-05-02', source: 'file_name' });
    assert.equal(findExplicitDocumentDate('Data referto: 31/02/2025', 'x.pdf'), null);
});

test('candidates: lab rows with evidence, explicit ICD with negation, catalog-only exemptions, full text kept', () => {
    const text = [
        'Referto di laboratorio', 'Glucosio 110 mg/dL 70-99 H', 'Creatinina 0,9 mg/dL 0,6-1,2',
        'Ceruloplasmina 30 mg/dL 20-60',
        'Diagnosi: ICD-10 I10 Ipertensione essenziale', 'Nega diabete ICD-10 E11.9 diabete mellito tipo 2',
        'Esenzione 031 per ipertensione', 'Esenzione 999 inesistente', 'Note libere non strutturabili.',
    ].join('\n');
    const { units } = splitDossierUnits(text, null);
    const { facts } = extractDossierCandidates({ fileName: 'esami.pdf', text, units, documentDate: null, exemptionCodes: new Set(['031']) });
    const observations = facts.filter((fact) => fact.kind === 'observation');
    assert.deepEqual(observations.map((fact) => fact.values.display), ['Glucosio', 'Creatinina', 'Ceruloplasmina']);
    assert.equal(observations[0].values.code, '2345-7');
    assert.equal(observations[0].values.observedAt, '', 'missing date stays missing');
    assert.equal(text.slice(observations[0].evidence!.start, observations[0].evidence!.end), 'Glucosio 110 mg/dL 70-99 H');
    const diagnoses = facts.filter((fact) => fact.kind === 'diagnosis');
    assert.deepEqual(diagnoses.map((fact) => [fact.values.code, fact.negated]), [['I10', false], ['E11.9', true]]);
    assert.deepEqual(facts.filter((fact) => fact.kind === 'exemption').map((fact) => fact.values.code), ['031']);
    const entry = facts.find((fact) => fact.origin === 'parser:document')!;
    assert.deepEqual([entry.values.textSource, entry.values.text], ['document', ''], 'the document entry refers to the single stored full text');
    assert.ok(dossierFactBlockers(observations[0]).some((item) => item.includes('Data mancante')));
    assert.ok(dossierFactBlockers(observations[2]).some((item) => item.includes('code')), 'LOINC code is never invented');
    assert.ok(dossierFactBlockers(diagnoses[1]).some((item) => item.includes('nega')));
});

function fact(kind: DossierFact['kind'], values: Record<string, string>, factId = `${kind}-${Object.values(values).join('-')}`): DossierFact {
    return { factId, kind, origin: 'manual', evidence: null, negated: false, values, decision: 'pending' };
}

for (const { label, line, origin, field, expected } of [
    { label: 'Laboratorio CRLF', line: 'Glucosio 110 mg/dL 70-99 H', origin: 'parser:lab', field: 'display', expected: 'Glucosio 110 mg/dL 70-99 H' },
    { label: 'Esenzione CRLF', line: 'Esenzioni 013 048', origin: 'parser:exemption', field: 'code', expected: '048' },
    { label: 'Esenzione CRLF con spazi multipli', line: 'Esenzione    048', origin: 'parser:exemption', field: 'code', expected: '048' },
]) {
    test(label, () => {
        const text = ['## Pagina 1', 'Copertina', '## Pagina 2', 'Città 🧪', 'Riga α', 'Riga β', line, 'Note'].join('\r\n');
        const { units } = splitDossierUnits(text, 2);
        const { facts } = extractDossierCandidates({ fileName: 'referto.pdf', text, units, documentDate: null, exemptionCodes: new Set(['013', '048']) });
        const fact = facts.find((item) => item.origin === origin && item.values[field] === (field === 'display' ? 'Glucosio' : expected));
        assert.ok(fact?.evidence);
        assert.equal(fact.evidence.unit, 2);
        const page = units[1];
        assert.equal(text.slice(page.start + fact.evidence.start, page.start + fact.evidence.end), expected);
        assert.equal(fact.evidence.excerpt, expected);
    });
}

test('lab rows rendered by AnyDoc as markdown headings keep exact evidence offsets', () => {
    const text = '## Referto di laboratorio\n\n## Glucosio 110 mg/dL 70-99 H\n\n- Creatinina 0,9 mg/dL 0,6-1,2';
    const { facts } = extractDossierCandidates({ fileName: 'x.pdf', text, units: splitDossierUnits(text, null).units, documentDate: '2025-01-10', exemptionCodes: empty });
    const observations = facts.filter((fact) => fact.kind === 'observation');
    assert.deepEqual(observations.map((fact) => fact.values.display), ['Glucosio', 'Creatinina']);
    assert.equal(text.slice(observations[0].evidence!.start, observations[0].evidence!.end), '## Glucosio 110 mg/dL 70-99 H');
    assert.equal(observations[0].values.observedAt, '2025-01-10');
});

test('ICD candidates stay separate and keep their own negation when the extractor merges lines', () => {
    const text = 'Diagnosi: ICD-10 I10 Ipertensione essenziale Nega diabete ICD-10 E11.9 diabete mellito. Non ICD-9 401.9 noto';
    const { facts } = extractDossierCandidates({ fileName: 'x.pdf', text, units: splitDossierUnits(text, null).units, documentDate: null, exemptionCodes: empty });
    const diagnoses = facts.filter((fact) => fact.kind === 'diagnosis');
    assert.deepEqual(diagnoses.map((fact) => [fact.values.code, fact.values.description, fact.negated]),
        [['I10', 'Ipertensione essenziale', false], ['E11.9', 'diabete mellito', true], ['401.9', 'noto', true]]);
});

test('reconciliation: cross-document duplicates, value conflicts, already present and dosage variation', () => {
    const current = { diagnoses: [{ code: 'I10', system: 'ICD-10', description: 'Ipertensione', date: '2020-01-01' }], exemptions: ['031'],
        therapies: [{ id: 't1', drugName: 'Ramipril', dosage: '5 mg 1 cp', status: 'active', startDate: '2023-01-01' }],
        observations: [], entries: [], servicePrescriptions: [], prostheticPrescriptions: [] };
    const glucose = (value: string) => fact('observation', { display: 'Glucosio', code: '', value, unit: 'mg/dL', observedAt: '2025-01-10' }, `g-${value}`);
    const result = reconcileDossierFacts([
        { documentKey: 'd2', documentDate: '2025-02-01', facts: [glucose('110'), fact('exemption', { code: '031' })] },
        { documentKey: 'd1', documentDate: '2025-01-10', facts: [glucose('110'), fact('therapy', { drugName: 'ramipril', dosage: '10 mg', status: 'completed', startDate: '2022-01-01' })] },
        { documentKey: 'd3', documentDate: '2025-03-01', facts: [glucose('140')] },
    ], current);
    assert.equal(result.get('d1#g-110')!.status, 'new');
    assert.equal(result.get('d2#g-110')!.status, 'duplicate_in_dossier');
    assert.deepEqual(result.get('d2#g-110')!.relatedFactRefs, ['d1#g-110']);
    assert.equal(result.get('d3#g-140')!.status, 'conflict');
    assert.equal(result.get('d2#exemption-031')!.status, 'already_present');
    assert.equal([...result.entries()].find(([key]) => key.startsWith('d1#therapy'))![1].status, 'conflict');
});

function record(overrides: Partial<DossierRecord> = {}): DossierRecord {
    return {
        schemaVersion: DOSSIER_SCHEMA_VERSION, importId: 'imp-1',
        source: { sha256: 'a'.repeat(64), byteLength: 10, mediaType: 'application/pdf', kind: 'pdf', relativePath: 'Cartella/Paziente/x.pdf', fileName: 'x.pdf' },
        preservation: { state: 'verified', reusedExisting: false },
        extraction: { state: 'extracted', engine: 'anydoc', pageCount: null, ocrPageCount: 0, unitBasis: 'document',
            units: [{ index: 1, kind: 'document', start: 0, end: 9 }], text: { location: 'parse_bundle', sha256: 'b'.repeat(64), chars: 9 } },
        identity: { taxCodes: [], status: 'no_document_cf', confirmedAt: '2026-11-03T00:00:00.000Z' },
        documentDate: null, classification: 'unknown', facts: [], residualReview: { state: 'acknowledged' }, applied: [],
        updatedAt: '2026-11-03T00:00:00.000Z', ...overrides,
    };
}

test('artifact: dossier key added to a valid v1 artifact; existing consumers keep reading it', () => {
    const snapshot = writeDossierRecordIntoSnapshot(undefined, record(), { attachmentId: 'att-1', fileName: 'x.pdf', text: 'testo pieno' });
    const v1 = parseDocumentParseEvidenceArtifactSnapshot(snapshot);
    assert.ok(v1, 'v1 consumers still parse the artifact');
    assert.equal(v1!.parseBundle.rawMarkdownExcerpt, 'testo pieno');
    const read = readDossierRecord(snapshot);
    assert.equal(read.status, 'present');
    assert.equal(resolveDossierText(snapshot, (read as { record: DossierRecord }).record), 'testo pieno');
    const plan = buildDocumentEvidenceBackfillPlan([{ id: 'att-1', patientId: 'p', fileName: 'x.pdf', createdAt: new Date(), parseEvidenceArtifactSnapshot: snapshot }]);
    assert.equal(plan.items[0].decision, 'skip_existing_artifact', 'backfill does not rebuild (and drop) the dossier');
    const merged = writeDossierRecordIntoSnapshot(snapshot, record({ importId: 'imp-2' }), { attachmentId: 'att-1', fileName: 'x.pdf', text: null });
    assert.equal(parseDocumentParseEvidenceArtifactSnapshot(merged)!.parseBundle.rawMarkdownExcerpt, 'testo pieno', 'merge keeps v1 fields');
    assert.throws(() => writeDossierRecordIntoSnapshot('{"schemaVersion":"other"}', record(), { attachmentId: 'a', fileName: 'x', text: null }), DossierArtifactConflictError);
    assert.equal(readDossierRecord(JSON.stringify({ dossier: { schemaVersion: DOSSIER_SCHEMA_VERSION } })).status, 'invalid');
});

test('il Dossier rilegge la mappa archiviata e scarta una mappa di un altro originale', () => {
    const original = record();
    const sourceSha256 = original.source.sha256;
    const stepMap: DossierStepMap = { schemaVersion: 1, sourceSha256, kind: 'paged', pages: [
        { page: 1, status: 'unlocated', steps: [{ id: dossierStepId(sourceSha256, 1, 1), text: 'Passo sintetico', bounds: null }] },
        { page: 2, status: 'unreadable', steps: [] },
    ] };
    const withMap = { ...original, extraction: { ...original.extraction, stepMap } };
    const serialize = (input: DossierRecord) => writeDossierRecordIntoSnapshot(undefined, input,
        { attachmentId: 'att-1', fileName: 'x.pdf', text: 'testo pieno' });
    assert.deepEqual(readDossierRecord(serialize(withMap)), { status: 'present', record: {
        ...withMap, extraction: { ...withMap.extraction, stepMap: { ...stepMap, coverage: 'partial' } },
    } });
    const replaced = { ...withMap, source: { ...withMap.source, sha256: 'c'.repeat(64) } };
    assert.deepEqual(readDossierRecord(serialize(replaced)),
        { status: 'present', record: { ...replaced, extraction: original.extraction } });
    assert.deepEqual(readDossierRecord(serialize(original)), { status: 'present', record: original });
});

test('artifact: a property the dossier does not know survives every dossier write', () => {
    const base = JSON.parse(writeDossierRecordIntoSnapshot(undefined, record(), { attachmentId: 'att-1', fileName: 'x.pdf', text: 'testo pieno' }));
    const extended = JSON.stringify({ ...base, propertyTheDossierDoesNotKnow: { kept: true } });
    const merged = JSON.parse(writeDossierRecordIntoSnapshot(extended, record({ importId: 'imp-2' }), { attachmentId: 'att-1', fileName: 'x.pdf', text: null }));
    assert.deepEqual(merged.propertyTheDossierDoesNotKnow, { kept: true });
    assert.equal(merged.dossier.importId, 'imp-2');
});

test('coverage: failed extraction, unverified text, pending decisions and uncertain writes are never complete', () => {
    assert.deepEqual(evaluateDossierCoverage(record(), true), { complete: true, gaps: [] });
    assert.ok(evaluateDossierCoverage(record({ extraction: { state: 'failed', detail: 'image_or_scan' } }), false).gaps.includes('extraction_failed'));
    assert.ok(evaluateDossierCoverage(record(), false).gaps.includes('text_unverified'));
    assert.ok(evaluateDossierCoverage(record({ preservation: { state: 'pending_readback', reusedExisting: false } }), true).gaps.includes('not_preserved'));
    const accepted = { ...fact('exemption', { code: '031' }), decision: 'accepted' as const };
    assert.ok(evaluateDossierCoverage(record({ facts: [accepted] }), true).gaps.includes('apply_pending'));
    const uncertain = record({ facts: [accepted], applied: [{ factId: accepted.factId, target: 'patient_exemptions', recordId: null, outcome: 'uncertain', at: 'x' }] });
    assert.ok(evaluateDossierCoverage(uncertain, true).gaps.includes('apply_uncertain'));
    assert.ok(evaluateDossierCoverage(record({ residualReview: { state: 'pending' } }), true).gaps.includes('residual_pending'));
    assert.equal(evaluateDossierCoverage(record({ extraction: { state: 'not_extracted', reason: 'signed_p7m' } }), false).complete, false);
});

test('receipt is aggregate: no names, paths, codes, text or identifiers', () => {
    const accepted = { ...fact('exemption', { code: '031' }), decision: 'accepted' as const };
    const r = record({ facts: [accepted], identity: { taxCodes: [{ value: CF_A, role: 'patient_cf', checksumValid: true }], status: 'matched', confirmedAt: 'x' } });
    const measured = { ...r, storage: { originalCiphertextChars: 100, measuredAt: 'x' } };
    const receipt = buildDossierReceipt([{ record: measured, coverage: evaluateDossierCoverage(measured, true), artifactCiphertextChars: 50 },
        { record: r, coverage: evaluateDossierCoverage(r, true), artifactCiphertextChars: null }], new Date('2026-11-03T00:00:00Z'));
    const serialized = JSON.stringify(receipt);
    for (const forbidden of [CF_A, 'x.pdf', 'Cartella', 'imp-1', 'a'.repeat(64), '031']) assert.equal(serialized.includes(forbidden), false, forbidden);
    assert.equal(receipt.sources, 2);
    const stale = buildDossierReceipt([{ record: r, coverage: evaluateDossierCoverage(r, true, 'changed-source') }], new Date('2026-11-03T00:00:00Z'));
    assert.equal(stale.preservedVerified, 0, 'a receipt cannot count a readback of another source version');
    assert.deepEqual(receipt.measuredStoredBytes, { originals: 100, originalsUnmeasured: 1, artifacts: 50, artifactsUnmeasured: 1 }, 'unmeasured is counted, never shown as zero');
});

test('backfill rebuild cannot propose replacing an artifact that carries dossier decisions and provenance', () => {
    const text = 'Testo completo di un documento sintetico con informazioni da conservare.';
    const snapshot = writeDossierRecordIntoSnapshot(undefined, record(), { attachmentId: 'att-1', fileName: 'x.pdf', text });
    const plan = buildDocumentEvidenceBackfillPlan([{ id: 'att-1', patientId: 'p', fileName: 'x.pdf', createdAt: '2026-11-03',
        rawMarkdown: text, parseEvidenceArtifactSnapshot: snapshot }], { rebuildExisting: true });
    assert.equal(plan.items[0].decision, 'skip_existing_artifact');
    assert.equal(plan.items[0].candidateArtifact, undefined);
});

test('observations with opposite numeric sign or a different unit are not already present', () => {
    for (const changed of [{ value: '-5', unitCode: 'mmol/L' }, { value: '5', unitCode: 'mg/dL' }]) {
        const candidate = fact('observation', { code: 'base-excess', display: 'Base excess', value: '5', unitCode: 'mmol/L', observedAt: '2025-01-10' }, 'measurement');
        const current = { diagnoses: [], exemptions: [], therapies: [], entries: [], servicePrescriptions: [], prostheticPrescriptions: [],
            observations: [{ id: 'o1', code: 'base-excess', display: 'Base excess', observedAt: '2025-01-10', ...changed }] };
        const result = reconcileDossierFacts([{ documentKey: 'd1', documentDate: '2025-01-10', facts: [candidate] }], current);
        assert.equal(result.get('d1#measurement')!.status, 'conflict', JSON.stringify(changed));
    }
});

test('same drug and date with a different dosage across documents is a conflict, not a duplicate', () => {
    const candidate = (dosage: string) => fact('therapy', { drugName: 'Ramipril', dosage, status: 'completed', startDate: '2025-01-10' }, 'therapy');
    const current = { diagnoses: [], exemptions: [], therapies: [], observations: [], entries: [], servicePrescriptions: [], prostheticPrescriptions: [] };
    const result = reconcileDossierFacts([
        { documentKey: 'd1', documentDate: '2025-01-10', facts: [candidate('5 mg')] },
        { documentKey: 'd2', documentDate: '2025-01-11', facts: [candidate('10 mg')] },
    ], current);
    assert.equal(result.get('d2#therapy')!.status, 'conflict');
});

// ---------------------------------------------------------------------------
// Proposte strutturate da sezioni esplicite (WUL-804, ripresa)
// ---------------------------------------------------------------------------

function candidates(text: string, documentDate: string | null = '2025-03-01') {
    return extractDossierCandidates({ fileName: 'x.pdf', text, units: splitDossierUnits(text, null).units, documentDate, exemptionCodes: empty }).facts;
}

test('medications from an explicit therapy section: dose only if written, historical by default, negation kept', () => {
    const text = 'Lettera sintetica\nTerapia domiciliare:\n- Ramipril 5 mg 1 cp al mattino\n- Bisoprololo 2,5 mg 1 cp\n- Paracetamolo al bisogno\n- non assume anticoagulanti\n\nAltro testo.';
    const therapies = candidates(text).filter((fact) => fact.kind === 'therapy');
    assert.deepEqual(therapies.map((fact) => [fact.values.drugName, fact.values.dosage, fact.values.status, fact.values.startDate, fact.negated]), [
        ['Ramipril', '5 mg 1 cp al mattino', 'completed', '', false],
        ['Bisoprololo', '2,5 mg 1 cp', 'completed', '', false],
        ['Paracetamolo al bisogno', '', 'completed', '', false],
        ['non assume anticoagulanti', '', 'completed', '', true],
    ]);
    assert.equal(therapies[0].values.temporality, 'in atto secondo il documento');
    assert.equal(text.slice(therapies[0].evidence!.start, therapies[0].evidence!.end), 'Ramipril 5 mg 1 cp al mattino');
    assert.ok(dossierFactBlockers(therapies[0]).some((item) => item.includes('Data mancante')), 'start date is never invented');
    assert.ok(dossierFactBlockers(therapies[2]).some((item) => item.includes('dosage')));
});

test('service request with items, NRE, priority and question; prosthetics with explicit ISO code and status', () => {
    const text = expandDemoIdentifiers('Ricetta sintetica NRE: NRE_TEST_000008 Priorità: B\nQuesito diagnostico: dispnea da sforzo\nPrestazioni richieste:\n1) Ecocardiogramma\n2) Visita cardiologica\n\nAusili prescritti: deambulatore ISO 12.06.06; materasso antidecubito');
    const facts = candidates(text);
    const service = facts.find((fact) => fact.kind === 'service_prescription')!;
    assert.deepEqual([service.values.serviceName, service.values.items, service.values.requestReference, service.values.priority, service.values.clinicalQuestion, service.values.prescribedAt],
        ['Ecocardiogramma', 'Ecocardiogramma\nVisita cardiologica', expandDemoIdentifiers('NRE_TEST_000008'), 'B', 'dispnea da sforzo', '2025-03-01']);
    assert.ok(dossierFactBlockers(service).some((item) => item.includes('category')), 'category is not invented');
    const aids = facts.filter((fact) => fact.kind === 'prosthetic');
    assert.deepEqual(aids.map((fact) => [fact.values.description, fact.values.isoCode, fact.values.status]),
        [['deambulatore', '12.06.06', 'prescribed'], ['materasso antidecubito', '', 'prescribed']]);
    assert.equal(facts.some((fact) => fact.kind === 'therapy'), false, 'requests are never medications');
});

test('merged paragraph: sections still separate; family history is not a patient diagnosis; uncertainty kept', () => {
    const text = 'Visita sintetica Anamnesi familiare: padre con infarto. Diagnosi: sospetta BPCO; ipertensione arteriosa Valutazione: paziente orientato, deambula con bastone Caregiver: figlia convivente';
    const facts = candidates(text);
    const family = facts.find((fact) => fact.kind === 'anamnesis')!;
    assert.equal(family.values.subject, 'familiare');
    const diagnoses = facts.filter((fact) => fact.kind === 'diagnosis');
    assert.deepEqual(diagnoses.map((fact) => [fact.values.description, fact.values.certainty, fact.values.code]),
        [['sospetta BPCO', 'incerta', ''], ['ipertensione arteriosa', '', '']]);
    assert.equal(facts.find((fact) => fact.kind === 'assessment')!.values.text, 'paziente orientato, deambula con bastone');
    assert.equal(facts.find((fact) => fact.kind === 'care_context')!.values.text, 'figlia convivente');
});

test('reported scales and invalidity are transcribed values; unperformed scales stay residual', () => {
    const text = 'Valutazione multidimensionale sintetica. Indice di Barthel 60/100. MMSE non eseguito 0. Invalidità civile riconosciuta al 100% con indennità di accompagnamento.';
    const facts = candidates(text);
    const scales = facts.filter((fact) => fact.kind === 'reported_scale');
    assert.deepEqual(scales.map((fact) => [fact.values.scaleName, fact.values.scaleTotal, fact.values.scaleMax, fact.negated]),
        [['Barthel', '60', '100', false]]);
    assert.ok(dossierResidualSegments(text, splitDossierUnits(text, null).units, facts).some((part) => part.excerpt.includes('MMSE non eseguito 0')));
    assert.equal(candidates('Non somministrato MMSE: 0').find((fact) => fact.kind === 'reported_scale')?.negated, true);
    const invalidity = facts.find((fact) => fact.kind === 'invalidity')!;
    assert.deepEqual([invalidity.values.percentage, invalidity.values.allowance], ['100', 'riconosciuta']);
});

test('lab LOINC/UCUM only from an exact local catalog match; ambiguous or unknown analytes stay uncoded', () => {
    const text = 'Creatinina 0,9 mg/dL 0,6-1,2\nGlicemia 110 mg/dL 70-99\nCreatinina 80 umol/L 50-110\nFerritina 30 ng/mL 15-150\nCeruloplasmina 30 mg/dL 20-60';
    const observations = candidates(text).filter((fact) => fact.kind === 'observation');
    assert.deepEqual(observations.map((fact) => [fact.values.display, fact.values.code, fact.values.unitCode]), [
        ['Creatinina', '2160-0', 'mg/dL'],
        ['Glicemia', '2345-7', 'mg/dL'],
        ['Creatinina', '', ''],
        ['Ferritina', loincLabTableCode(readLoincLabTable(), 'Ferritina', 'ng/mL'), 'ng/mL'],
        ['Ceruloplasmina', '', ''],
    ]);
});

test('WUL-929: a synthetic report with ten common exams from the LOINC table yields ten coded observations; a rare exam stays uncoded', () => {
    const table = readLoincLabTable();
    const exams = [
        ['Acido urico', '5,2', 'mg/dL', '3,5-7,2'],
        ['Magnesio', '2,1', 'mg/dL', '1,6-2,6'],
        ['Fosforo', '3,4', 'mg/dL', '2,5-4,5'],
        ['Bilirubina diretta', '0,2', 'mg/dL', '0-0,3'],
        ['Proteine totali', '7,1', 'g/dL', '6,4-8,3'],
        ['Lipasi', '35', 'U/L', '13-60'],
        ['CPK', '120', 'U/L', '30-200'],
        ['Sideremia', '90', 'ug/dL', '60-170'],
        ['PSA totale', '1,2', 'ng/mL', '0-4'],
        ['NT-proBNP', '80', 'pg/mL', '0-125'],
    ] as const;
    const text = ['Referto di laboratorio sintetico', ...exams.map((exam) => exam.join(' ')), 'Ceruloplasmina 30 mg/dL 20-60'].join('\n');
    const observations = candidates(text, '2026-11-20').filter((fact) => fact.kind === 'observation');
    assert.deepEqual(observations.map((fact) => [fact.values.display, fact.values.code, fact.values.value, fact.values.unit, fact.values.unitCode]), [
        ...exams.map(([name, value, unit]) => [name, loincLabTableCode(table, name, unit), value.replace(',', '.'), unit, unit]),
        ['Ceruloplasmina', '', '30', 'mg/dL', ''],
    ]);
    assert.deepEqual(observations.slice(0, 10).map((fact) => dossierFactBlockers(fact)), exams.map(() => []));
    assert.deepEqual(dossierFactBlockers(observations[10]), ['Campo obbligatorio mancante: code.', 'Campo obbligatorio mancante: unitCode.']);
});

test('WUL-929: right name in an unexpected unit, an exam awaiting validation and a near name stay uncoded', () => {
    const text = [
        'Acido urico 300 umol/L 200-420',
        'LDH 200 U/L 120-250',
        'Ferritina sierica 30 ng/mL 15-150',
        'Ca 2,3 mmol/L 2,1-2,6',
        'Microalbuminuria 15 mg/L 0-20',
        'Proteine urine 30 mg/dL 0-10',
        'D-dimero 0,32 mg/L 0-0,5',
        'Troponina 12 ng/L 0-14',
    ].join('\n');
    const observations = candidates(text).filter((fact) => fact.kind === 'observation');
    assert.deepEqual(observations.map((fact) => fact.values.code), observations.map(() => ''));
    assert.deepEqual(observations.map((fact) => fact.values.display),
        ['Acido urico', 'LDH', 'Ferritina sierica', 'Ca', 'Microalbuminuria', 'Proteine urine', 'D-dimero', 'Troponina']);
});

test('WUL-929: units as printed on Italian reports are table data; the code, value and UCUM unit come from the table, nothing is converted', () => {
    const table = readLoincLabTable();
    const exams = [
        ['Vitamina D 25-OH', '45', 'nmol/L', '50-125', 'nmol/L'],
        ['Vitamina B12', '350', 'pmol/l', '150-650', 'pmol/L'],
        ['Folati', '20,5', 'nmol/L', '7-45', 'nmol/L'],
        ['INR', '1,10', '', '0,80-1,20', '{INR}'],
        ['PT INR', '2,5', 'INR', '2,0-3,0', '{INR}'],
        ['Tempo di protrombina', '12,1', 'sec', '9,5-13,5', 's'],
        ['aPTT', '30', 's', '25-35', 's'],
        ['aPTT ratio', '1,05', '', '0,80-1,20', '{ratio}'],
        ['PTT ratio', '1,1', 'ratio', '0,8-1,2', '{ratio}'],
        ['Rapporto albumina/creatinina', '12', 'mg/g', '0-30', 'mg/g{creat}'],
        ['Anticorpi anti-TPO', '12', 'UI/mL', '0-34', '[IU]/mL'],
        ['pH urine', '6,0', '', '5,0-8,0', '[pH]'],
    ] as const;
    const text = ['Referto di laboratorio sintetico', ...exams.map(([name, value, unit, range]) => [name, value, unit, range].filter(Boolean).join(' '))].join('\n');
    const observations = candidates(text, '2026-11-20').filter((fact) => fact.kind === 'observation');
    assert.deepEqual(observations.map((fact) => [fact.values.display, fact.values.code, fact.values.value, fact.values.unit, fact.values.unitCode]),
        exams.map(([name, value, unit, , ucum]) => [name, loincLabTableCode(table, name, ucum), value.replace(',', '.'), unit, ucum]));
    assert.deepEqual(observations.map((fact) => dossierFactBlockers(fact)), exams.map(() => []));
});

test('WUL-929: a spelling the table does not list, a missing unit, a non-numeric value and a name awaiting validation stay without code', () => {
    const lines = [
        'Vitamina D 25-OH 45 NMOL/L 50-125',
        'Vitamina B12 350 pmol/mL 150-650',
        'Anticorpi anti-TPO 12 U/mL 0-34',
        'Anticorpi anti-TPO 12 kUI/L 0-34',
        'Tempo di protrombina 12,1 S 9,5-13,5',
        'Tempo di protrombina 12,1 secondi 9,5-13,5',
        'Vitamina D 25-OH 45 50-125',
        'Tempo di protrombina 12,1 9,5-13,5',
        'aPTT 1,05 0,80-1,20',
        'aPTT 30 25-35',
        'Glicemia 95 70-110',
        'Peso specifico urine 1020 1005-1030',
        'Peso specifico urine 1,020 1,005-1,030',
        'ACR (mg/mmol) 2,5 mg/mmol 0-3',
        'INR <1,0 0,8-1,2',
        'INR 1,1,2 0,8-1,2',
        'Microalbuminuria 15 mg/L 0-20',
        'Proteine urine 30 mg/dL 0-10',
        'eGFR 80 60-120',
        'HbA1c 40 20-42',
        'Nitriti 0 0-0',
    ];
    const observations = candidates(lines.join('\n')).filter((fact) => fact.kind === 'observation');
    assert.deepEqual(observations.filter((fact) => fact.values.code || fact.values.unitCode).map((fact) => fact.evidence?.excerpt), []);
    assert.deepEqual(observations.map((fact) => fact.evidence?.excerpt), [
        'Vitamina D 25-OH 45 NMOL/L 50-125', 'Tempo di protrombina 12,1 S 9,5-13,5', 'Microalbuminuria 15 mg/L 0-20', 'Proteine urine 30 mg/dL 0-10',
    ], 'a missing unit is read only where the table declares it, so the other rows stay in the diary as on main');
});

test('WUL-929: synthetic Italian report covering all 14 clinical choices keeps every number as read', () => {
    const lines = [
        'Glicemia 104 mg/dL 70-99',
        'Glicemia capillare 92 mg/dL 70-99',
        'Azotemia 42 mg/dL 10-50',
        'Urea 6,4 mmol/L 2,5-7,5',
        'BUN 18 mg/dL 7-20',
        'Calcio totale 9,3 mg/dL 8,5-10,5',
        'Calcio totale 2,32 mmol/L 2,1-2,6',
        'FT4 1,15 ng/dL 0,9-1,7',
        'FT4 15,2 pmol/l 10-22',
        'FT3 3,2 pg/mL 2,0-4,4',
        'FT3 4,9 pmol/L 3,1-6,8',
        'HbA1c 6,5 % 4,0-6,0',
        'HbA1c 48 mmol/mol 20-42',
        'eGFR 72 mL/min/1,73m2 60-120',
        'eGFR CKD-EPI 2021 72 mL/min/1,73m2 60-120',
        'eGFR CKD-EPI 2009 70 mL/min/1.73m2 60-120',
        'eGFR MDRD 68 mL/min/1.73m2 60-120',
        'Colesterolo LDL 115 mg/dL 0-100',
        'Colesterolo LDL calcolato 112 mg/dL 0-100',
        'Colesterolo LDL diretto 118 mg/dL 0-100',
        'PCR 12,4 mg/L 0-5',
        'PCR 1,24 mg/dL 0-0,5',
        'hs-CRP 2,4 mg/L 0-3',
        'hs-CRP 0,24 mg/dL 0-0,3',
        'LDH 210 U/L 120-250',
        'LDH IFCC 210 U/L 120-250',
        'VES 14 mm/h 0-20',
        'VES Westergren 14 mm/h 0-20',
        'Neutrofili 4,2 10^9/L 1,8-7,0',
        'Neutrofili 60 % 40-75',
        'Reticolociti 1,1 % 0,5-2,0',
        'D-dimero 320 ng/mL 0-500',
        'D-dimero FEU 320 ng/mL 0-500',
        'D-dimero DDU 180 ug/L 0-250',
        'Troponina 12 ng/L 0-14',
        'Troponina I hs 12 ng/L 0-14',
        'Troponina T hs 14 ng/L 0-14',
        'Troponina I 0,03 ng/mL 0-0,04',
        'Troponina T 0,02 ng/mL 0-0,03',
        'pH urine 6,0 5,0-8,0',
        'Proteine urine 30 mg/dL 0-10',
    ].join('\n');
    const observations = candidates(lines, '2026-11-25').filter((fact) => fact.kind === 'observation');
    assert.deepEqual(
        observations.map((fact) => [fact.values.display, fact.values.value, fact.values.code, fact.values.unitCode]),
        [
            ['Glicemia', '104', '2345-7', 'mg/dL'],
            ['Glicemia capillare', '92', '2339-0', 'mg/dL'],
            ['Azotemia', '42', '3091-6', 'mg/dL'],
            ['Urea', '6.4', '22664-7', 'mmol/L'],
            ['BUN', '18', '3094-0', 'mg/dL'],
            ['Calcio totale', '9.3', '17861-6', 'mg/dL'],
            ['Calcio totale', '2.32', '2000-8', 'mmol/L'],
            ['FT4', '1.15', '3024-7', 'ng/dL'],
            ['FT4', '15.2', '14920-3', 'pmol/L'],
            ['FT3', '3.2', '3051-0', 'pg/mL'],
            ['FT3', '4.9', '14928-6', 'pmol/L'],
            ['HbA1c', '6.5', '4548-4', '%'],
            ['HbA1c', '48', '59261-8', 'mmol/mol'],
            ['eGFR', '72', '', ''],
            ['eGFR CKD-EPI 2021', '72', '98979-8', 'mL/min/{1.73_m2}'],
            ['eGFR CKD-EPI 2009', '70', '62238-1', 'mL/min/{1.73_m2}'],
            ['eGFR MDRD', '68', '77147-7', 'mL/min/{1.73_m2}'],
            ['Colesterolo LDL', '115', '2089-1', 'mg/dL'],
            ['Colesterolo LDL calcolato', '112', '13457-7', 'mg/dL'],
            ['Colesterolo LDL diretto', '118', '18262-6', 'mg/dL'],
            ['PCR', '12.4', '1988-5', 'mg/L'],
            ['PCR', '1.24', '1988-5', 'mg/dL'],
            ['hs-CRP', '2.4', '30522-7', 'mg/L'],
            ['hs-CRP', '0.24', '30522-7', 'mg/dL'],
            ['LDH', '210', '', ''],
            ['LDH IFCC', '210', '14804-9', 'U/L'],
            ['VES', '14', '30341-2', 'mm/h'],
            ['VES Westergren', '14', '4537-7', 'mm/h'],
            ['Neutrofili', '60', '770-8', '%'],
            ['Reticolociti', '1.1', '17849-1', '%'],
            ['D-dimero', '320', '48065-7', 'ng{FEU}/mL'],
            ['D-dimero FEU', '320', '48065-7', 'ng{FEU}/mL'],
            ['D-dimero DDU', '180', '48066-5', 'ug/L{DDU}'],
            ['Troponina', '12', '', ''],
            ['Troponina I hs', '12', '89579-7', 'ng/L'],
            ['Troponina T hs', '14', '67151-1', 'ng/L'],
            ['Troponina I', '0.03', '10839-9', 'ng/mL'],
            ['Troponina T', '0.02', '6598-7', 'ng/mL'],
            ['pH urine', '6.0', '5803-2', '[pH]'],
            ['Proteine urine', '30', '', ''],
        ],
    );
});

test('WUL-929: reported units never widen the prepared path or the pending names', async () => {
    const { REPORT_UNITS, catalogObservationCode, reportedObservationCode } = await import('./dossier-sections');
    const { loincObservationNames } = await import('../../terminology');
    for (const [name, unit] of [['INR', ''], ['Anticorpi anti-TPO', 'UI/mL'], ['Tempo di protrombina', 'sec'], ['Vitamina B12', 'pmol/l'], ['pH urine', '']] as const) {
        assert.equal(catalogObservationCode(name, unit, '1'), null, `${name} «${unit}» on the prepared path`);
        assert.ok(reportedObservationCode(name, unit, '1'), `${name} «${unit}» on a report`);
        for (const value of ['negativo', '<1', '1,1,2', '', 'tracce']) assert.equal(reportedObservationCode(name, unit, value), null, `${name} ${value}`);
    }
    const spellings = ['', ...REPORT_UNITS.spellings, ...new Set(loincObservationNames().map((entry) => entry.unit))];
    for (const { name } of loincObservationNames().filter((entry) => !entry.active)) {
        for (const unit of spellings) assert.equal(reportedObservationCode(name, unit, '1'), null, `${name} «${unit}»`);
        assert.equal(REPORT_UNITS.acceptsMissingUnit(name), false, name);
    }
});

test('residual text is everything no proposal covers, per unit', async () => {
    const { dossierResidualSegments } = await import('./dossier-import');
    const text = 'Terapia: Ramipril 5 mg\n\nNota libera senza struttura.';
    const { units } = splitDossierUnits(text, null);
    const facts = candidates(text);
    const residual = dossierResidualSegments(text, units, facts);
    assert.deepEqual(residual.map((segment) => segment.excerpt), ['Nota libera senza struttura.']);
});

test('a result row that is not read stays among the leftovers, on its own and as printed', async () => {
    const { dossierResidualSegments } = await import('./dossier-import');
    const text = 'Referto sintetico.\nTSH < 0,5 mUI/L 0,270 - 4,200\nCreatinina 0,9 mg/dL 0,5 - 1,1\nPiastrine 1,250,000 /uL 150,000 - 400,000 H\nNota libera.';
    const { units } = splitDossierUnits(text, null);
    const facts = candidates(text);
    assert.deepEqual(facts.filter(({ kind }) => kind === 'observation').map(({ values }) => values.display), ['Creatinina']);
    assert.deepEqual(dossierResidualSegments(text, units, facts).map(({ excerpt, unreadRow, start, end }) => [excerpt, unreadRow, text.slice(start, end).trim()]), [
        ['Referto sintetico.', false, 'Referto sintetico.'], ['TSH < 0,5 mUI/L 0,270 - 4,200', true, 'TSH < 0,5 mUI/L 0,270 - 4,200'],
        ['Piastrine 1,250,000 /uL 150,000 - 400,000 H', true, 'Piastrine 1,250,000 /uL 150,000 - 400,000 H'], ['Nota libera.', false, 'Nota libera.']]);
    const heading = 'Referto di laboratorio sintetico, prelievo eseguito in ambulatorio il giorno indicato nella testata. Creatinina 0,9 mg/dL 0,6 - 1,2';
    const merged = `${heading} Troponina T > 50 pg/mL 0 - 14 H Ferritina 4.853 ng/mL 13 - 150`;
    assert.deepEqual(dossierResidualSegments(merged, splitDossierUnits(merged, null).units, candidates(merged)).map(({ excerpt, unreadRow }) => [excerpt, unreadRow]),
        [[heading, true], ['Troponina T > 50 pg/mL 0 - 14 H', true]]);
});

const reading = (text: string, documentDate: string | null = '2026-01-10') => {
    const facts = candidates(text, documentDate);
    return {
        rows: facts.filter(({ kind }) => kind === 'observation').map(({ values, evidence }) => [values.display, values.value, values.unit, values.refText, values.observedAt, evidence?.excerpt]),
        unread: dossierResidualSegments(text, splitDossierUnits(text, null).units, facts).filter(({ unreadRow }) => unreadRow).map(({ excerpt }) => excerpt),
    };
};
const CREATININE = 'Creatinina 0,9 mg/dL 0,6 - 1,2';

test('a result fused with a heading is an unread row and the next ones are proposed', () => {
    for (const heading of ['Referto di laboratorio sintetico Data referto: 10/01/2026', 'Esame urine del 10/01/2026', 'Campione: 12345', `Codice fiscale: ${CF_A} Data referto: 10/01/2026`]) {
        assert.deepEqual(reading(`${heading} ${CREATININE}`), { rows: [], unread: [`${heading} ${CREATININE}`] }, heading);
        const { rows, unread } = reading(`${heading} ${CREATININE} Troponina T > 50 pg/mL 0 - 14 H Ferritina 85 ng/mL 13 - 150`);
        assert.deepEqual([rows.map(([name]) => name), unread], [['Ferritina'], [`${heading} ${CREATININE}`, 'Troponina T > 50 pg/mL 0 - 14 H']], heading);
    }
    const long = 'Referto di laboratorio sintetico, prelievo eseguito in ambulatorio, accettazione della mattina, stampa di prova Data referto: 10/01/2026';
    for (const result of ['Enzima ignoto 12 U/L 5 - 40', 'Globuli bianchi 7200 /mmc 4000 - 10000', 'Neutrofili 60 %', 'Creatinina: 0,9 mg/dL'])
        assert.deepEqual(reading(`${long} ${result}`), { rows: [], unread: [`${long} ${result}`] }, result);
});

test('every row of a fused paragraph is proposed on its own, whether or not the catalogue knows it', () => {
    const rows = ['Leucociti 7,2 10^3/uL 4 - 10', 'Eritrociti 5,1 10^6/uL 4,5 - 5,9', 'ALT (GPT) 22 U/L 5 - 41', 'LDH 180 U/L 135 - 225', 'TSH 2,1 mUI/L 0,27 - 4,2', 'PTH 40 pg/mL 15 - 65', 'Prolattina 30 ng/mL 4 - 23 H', 'Cortisolo 12 ug/dL 5 - 25'];
    assert.deepEqual(reading(rows.join(' ')).rows.map(([, , , , , excerpt]) => excerpt), rows);
    const unknown = 'Osmolalità 310 mOsm/kg 275 - 295 H';
    assert.deepEqual(reading(`${unknown} Prolattina 15 ng/mL 4 - 23`), { rows: [['Prolattina', '15', 'ng/mL', '4 - 23', '2026-01-10', 'Prolattina 15 ng/mL 4 - 23']], unread: [unknown] });
});

test('a proposal never contradicts the flag printed beside its row', () => {
    for (const mark of ['High', 'HIGH', 'H*', 'H.', 'Alto']) {
        const { rows, unread } = reading(`Ferritina 4,853 ng/mL 13 - 150 ${mark} Sodio 140 mmol/L 136 - 145`);
        assert.deepEqual([rows.some(([name]) => name === 'Ferritina'), unread.some(row => row.startsWith('Ferritina 4,853 ng/mL 13 - 150'))], [false, true], mark);
    }
    assert.deepEqual(reading('Ferritina 200 ng/mL 13 - 150 High Sodio 140 mmol/L 136 - 145').rows.map(([, value]) => value), ['200', '140']);
    const [row] = candidates('Ferritina 4.853 ng/mL 13 - 150 High Sodio 140 mmol/L 136 - 145').filter(({ kind }) => kind === 'observation').map(({ values }) => ({ ...values, value: values.value ?? null }));
    assert.deepEqual([row?.value, row && classifyObservationRange(row), row && measuredNumber(row)], ['4.853', 'da verificare', null]);
});

test('a normal row stays proposed when the next words only look like a printed flag', () => {
    for (const [row, next] of [
        ['Glicemia 92 mg/dL 70 - 100', 'H. pylori IgG 12 U/L 0 - 20'], ['Creatinina 0,9 mg/dL 0,5 - 1,2', 'H pylori IgG 3,1 U/mL 0 - 20'],
        ['LDL 92 mg/dL 0 - 115', 'High sensitivity troponina 5 ng/L 0 - 14'], ['LDL 90 mg/dL 0 - 115', 'Alto rischio 0 - 70 Sodio 140 mmol/L 135 - 145'],
        ['Glicemia 92 mg/dL 70 - 100', 'L. Caso ha validato. Sodio 140 mmol/L 135 - 145'],
    ]) assert.equal(reading(`${row} ${next}`).rows[0]?.at(-1), row, next);
});

test('dates, ages, telephone numbers and sample codes without results raise no unread row', () => {
    for (const text of [
        'Referto di laboratorio sintetico Codice fiscale paziente: XXXXX Data referto: 10/01/2026', 'Soggetto Fittizio Età 72 anni nato il 01/02/1950',
        'Prelievo del 10/01/2026 8 - 10', 'Ambulatorio aperto il 10/01/2026 ore 8-10', 'Età 72 Tel. 00-0000001', 'Campione 12345 Tel. 00-0000001',
        'Codice campione 2026-00123 accettazione 456789 pagina 1 di 2', 'Creatinina e glicemia da ripetere il 10/02/2026 ore 8.30, tel. 00 0000001',
        `Referto sintetico, ${'testo di prova '.repeat(8)}via delle Betulle 12 S. Alfa, riduzione del 20 % entro 6 mesi`, 'Campione: 12345 Materiale: siero',
        'Valori di riferimento: 70 - 99 mg/dL', 'Pressione arteriosa 130/80 mmHg, frequenza cardiaca 72 /min, SpO2 98 %, Ramipril 5 mg', 'Creatinina del 10/01/2026',
    ]) assert.deepEqual(reading(text), { rows: [], unread: [] }, text);
});

test('identity proposals only from explicit labels; birth date validated', async () => {
    const { proposeIdentityFields } = await import('./dossier-sections');
    const proposals = proposeIdentityFields('Cognome: Zcase Nome: Xdemo Data di nascita: 31/02/1950 nato il 01/01/1950', CF_A);
    assert.deepEqual(proposals.map((item) => [item.field, item.value]), [['taxCode', CF_A], ['lastName', 'Zcase'], ['firstName', 'Xdemo']]);
    assert.deepEqual(proposeIdentityFields('Assistito: Xdemo Zcase, nato il 01/01/1950', null).map((item) => [item.field, item.value]), [['birthDate', '1950-01-01']]);
});

test('a birth date said in words is proposed like a written one, and an impossible day is not', async () => {
    const { proposeIdentityFields } = await import('./dossier-sections');
    const spoken = proposeIdentityFields('Paziente: sono nata il 12 marzo 1951 a Milano.', null);
    assert.deepEqual(spoken.map((item) => [item.field, item.value, item.excerpt]), [['birthDate', '1951-03-12', 'nata il 12 marzo 1951']]);
    assert.deepEqual(proposeIdentityFields('nato il 31 febbraio 1950', null), []);
});

test('lab table rows merged into one paragraph are rebuilt conservatively and marked; evidence offsets stay exact', () => {
    const text = 'Referto sintetico\n\nCreatinina 0,9 mg/dL 0,6-1,2 Sodio 150 mmol/L 135-145 H Potassio 4,1 mmol/L 3,5-5,1';
    const observations = candidates(text, '2025-01-10').filter((fact) => fact.kind === 'observation');
    assert.deepEqual(observations.map((fact) => [fact.values.display, fact.values.value, fact.values.unit, fact.values.code]),
        [['Creatinina', '0.9', 'mg/dL', '2160-0'], ['Sodio', '150', 'mmol/L', '2951-2'], ['Potassio', '4.1', 'mmol/L', '2823-3']]);
    assert.equal(text.slice(observations[1].evidence!.start, observations[1].evidence!.end), 'Sodio 150 mmol/L 135-145 H');
    assert.ok(observations[1].values.rowSource, 'a rebuilt row is labelled for the physician');
    assert.equal(observations[0].values.rowSource, undefined);
});


test('scale years and future intervals are not transcribed scores', async () => {
    const { findScaleMentions } = await import('./dossier-sections');
    for (const source of ['MMSE nel 2025', 'Ripetere MMSE fra 6 mesi', 'Barthel 2025']) assert.deepEqual(findScaleMentions(source), [], source);
    assert.deepEqual(findScaleMentions('MMSE: 24/30; Barthel 60; NRS punteggio 4').map((m) => m.total), ['24', '60', '4']);
});

test('explicit ICD in family history does not become the patient diagnosis', () => {
    const facts = candidates('Anamnesi familiare: madre con ICD-10 E11.9 diabete mellito');
    assert.equal(facts.filter((f) => f.kind === 'diagnosis').length, 0);
    assert.ok(facts.some((f) => f.kind === 'anamnesis' && f.values.subject === 'familiare'));
});

test('identity: unlabeled and facility-adjacent codes remain visible and block the wrong patient', () => {
    const patients = [{ id: 'pa', taxCode: CF_A }, { id: 'pb', taxCode: CF_B }];
    for (const text of [
        `Lettera di dimissione\nSig. Zsample Xset nato il 10/12/1985\nC.F.: ${CF_B}`,
        `ASST Nord Milano - UO Medicina\nSig. Zsample Xset nato il 10/12/1985 C.F. ${CF_B}`,
        `Medico curante Dott. Casoy\nAssistito Zsample Xset\nCF ${CF_B}`,
    ]) {
        const document = { taxCodes: collectDossierTaxCodes(text) };
        const wrong = evaluateDossierGroupIdentity([document], patients, 'pa');
        assert.equal(wrong.blocking, true, text);
        assert.deepEqual(wrong.documentPatientCodes, [CF_B]);
        assert.doesNotMatch(wrong.message, /Nessun codice/u);
        assert.equal(evaluateDossierGroupIdentity([document], patients, 'pb').blocking, false);
        assert.deepEqual(evaluateDossierGroupIdentity([document], patients).candidatePatientIds, ['pb']);
    }
    // A previous artifact's heuristic professional role is not proof of attribution.
    assert.equal(evaluateDossierGroupIdentity([{ taxCodes: [{ value: CF_B, role: 'professional_cf', checksumValid: true }] }], patients, 'pa').blocking, true);
    for (const label of ['CF medico:', 'Codice fiscale del medico prescrittore:', 'Medico CF:']) {
        const document = { taxCodes: collectDossierTaxCodes(`Paziente CF ${CF_A}\n${label} ${CF_B}`) };
        assert.equal(evaluateDossierGroupIdentity([document], patients, 'pa').blocking, false, label);
    }
    // Repeating the same code without a professional label must not hide that occurrence.
    const repeated = { taxCodes: collectDossierTaxCodes(`CF medico: ${CF_B}\nC.F.: ${CF_B}`) };
    assert.equal(evaluateDossierGroupIdentity([repeated], patients, 'pa').blocking, true);
});

test('ICD subject follows explicit sections; punctuation alone does not establish a new subject', () => {
    for (const text of [
        'Anamnesi familiare: madre diabetica. Diagnosi: ICD-10 E11 diabete mellito tipo 2',
        'Madre diabetica. Diagnosi: ICD-10 E11 diabete mellito tipo 2',
    ]) {
        const facts = candidates(text);
        assert.deepEqual(facts.filter((f) => f.kind === 'diagnosis').map((f) => f.values.code), ['E11'], text);
        assert.equal(facts.some((f) => f.kind === 'anamnesis' && f.values.text?.includes('ICD-10 E11')), false);
    }
    for (const text of ['Anamnesi familiare:\n- padre ICD-10 I21 infarto miocardico', 'Anamnesi familiare:\nICD-10 I21 infarto miocardico acuto',
        'Madre diabetica. ICD-10 E11 diabete mellito tipo 2', 'Diagnosi: madre diabetica. ICD-10 E11 diabete mellito tipo 2']) {
        const facts = candidates(text);
        assert.equal(facts.some((f) => f.kind === 'diagnosis'), false);
        assert.ok(facts.some((f) => f.kind === 'anamnesis' && f.values.subject === 'familiare'));
    }
});

test('scale dates do not become scores and explicit scores after dates retain their evidence', async () => {
    const { findScaleMentions } = await import('./dossier-sections');
    for (const [text, total, max] of [
        ['MMSE 03/2021: 22/30', '22', '30'],
        ['MMSE 12/2019 punteggio 24', '24', ''],
        ['Barthel 06/2023 = 45/100', '45', '100'],
        ['MMSE 01/03/2021: 22/30', '22', '30'],
        ['MMSE 24/30', '24', '30'], ['Barthel 60/100', '60', '100'], ['CDR 0,5', '0,5', ''],
    ]) {
        const mentions = findScaleMentions(text);
        assert.deepEqual(mentions.map((m) => [m.total, m.max]), [[total, max]], text);
        assert.equal(text.slice(mentions[0].start, mentions[0].end), text);
    }
    for (const text of ['MMSE 03/2021', 'MMSE 01/03/2021', 'MMSE 2019: 24/30']) assert.deepEqual(findScaleMentions(text), [], text);
});

test('incomplete professional labels and narrative prose do not exclude patient codes', () => {
    const patients = [{ id: 'pa', taxCode: CF_A }, { id: 'pb', taxCode: CF_B }];
    for (const prefix of [
        'Assistito Medico\nC.F.', 'Sig. Zsample Xset, inviato dal medico\nC.F.:',
        "Paziente Zsample Xset, preso in carico dall'operatore\nCF",
        'CF\nmedico:', 'Codice fiscale del\nmedico:',
        'Medico\r\nCF:', 'Medico\u2028CF:',
        'Sig. Zsample Xset, inviato dal medico C.F.:', 'Assistito Medico C.F.:',
    ]) {
        const taxCodes = collectDossierTaxCodes(`${prefix} ${CF_B}`);
        assert.equal(evaluateDossierGroupIdentity([{ taxCodes }], patients, 'pa').blocking, true, prefix);
        assert.equal(taxCodes.some((code) => code.explicitProfessional), false, prefix);
    }
    // A stored attribution from the old, multiline rule must not survive as an exemption.
    const old = { taxCodes: [{ value: CF_B, role: 'professional_cf' as const, checksumValid: true, explicitProfessional: true }] };
    assert.equal(evaluateDossierGroupIdentity([old], patients, 'pa').blocking, true);
    for (const prefix of ['CF medico:', 'Codice fiscale del medico prescrittore:', 'Medico CF:', '  CF\toperatore:']) {
        const taxCodes = collectDossierTaxCodes(`Paziente CF ${CF_A}\n${prefix} ${CF_B}`);
        assert.equal(evaluateDossierGroupIdentity([{ taxCodes }], patients, 'pa').blocking, false, prefix);
    }
});

test('clinical abbreviations do not detach an ICD diagnosis from its family subject', () => {
    for (const text of [
        'Madre deceduta per ca. mammella ICD-10 C50',
        'Madre deceduta per ca. Mammella ICD-10 C50',
        'Padre: dec. per IMA ICD-10 I21 infarto',
        'Padre: dec. IMA ICD-10 I21 infarto',
        'Anamnesi: madre con diab. mell. ICD-10 E11',
        'Anamnesi: madre con diab. mell. tipo 2 ICD-10 E11',
        'Madre con npl. Mammella ICD-10 C50',
        'Madre ICD-10 E11 diabete; ICD-10 I10 ipertensione',
        'Madre deceduta per carcinoma mammella ICD-10 C50',
    ]) {
        const facts = candidates(text);
        assert.equal(facts.some((f) => f.kind === 'diagnosis'), false, text);
        assert.ok(facts.some((f) => f.kind === 'anamnesis' && f.values.subject === 'familiare' && f.values.text?.includes('ICD-10')), text);
    }
    const own = candidates('Madre deceduta per ca. mammella. Diagnosi: ICD-10 E11 diabete');
    assert.deepEqual(own.filter((f) => f.kind === 'diagnosis').map((f) => f.values.code), ['E11']);
});

test('patient names are read only from a labelled line, as capitalised words', async () => {
    const { collectDossierPatientNames, evaluateDossierGroupIdentity } = await import('./dossier-import');
    assert.deepEqual(collectDossierPatientNames([
        expandDemoIdentifiers('Paziente: **Xdemo Zcase**, codice fiscale CF_TEST_00000007'),
        'Cognome e nome: ZCASE XDEMO nato il 01/01/1980',
        'Assistita: Xalphà D’Ztest',
        'Paziente: vigile, collaborante, orientato',
        'Paziente: Collaborante e vigile',
        'PAZIENTE: VIGILE E COLLABORANTE',
        'Paziente: Vigile Collaborante',
        'PAZIENTE: ALLETTATO, NON DEAMBULANTE',
        'Assistito: Anziano Fragile',
        'Il paziente: riferisce dolore',
        'Ricoverato il paziente Xdemo Zcase',
    ].join('\n')), [['xdemo', 'zcase'], ['zcase', 'xdemo'], ['xalpha', 'd', 'ztest']]);
    const linked = [{ id: 'p', taxCode: '', firstName: 'Xalphà', lastName: "D'Ztest" }];
    assert.equal(evaluateDossierGroupIdentity([{ taxCodes: [], patientNames: [['xalpha', 'd', 'ztest']] }], linked, 'p').status, 'no_document_cf');
    assert.equal(evaluateDossierGroupIdentity([{ taxCodes: [], patientNames: [['xdemo', 'zcase']] }], linked, 'p').status, 'discordant_name');
    // Prescrizione con due riquadri «Cognome e nome» (assistita e prescrittore), come nei moduli di protesica reali.
    const twoBoxes = collectDossierPatientNames('COGNOME E NOME: D’ZTEST XALPHÀ          DATA DI NASCITA:\nCOGNOME E NOME: ZSAMPLE XSET          CODICE FISCALE: BN');
    assert.deepEqual(twoBoxes, [['d', 'ztest', 'xalpha'], ['zsample', 'xset']]);
    assert.equal(evaluateDossierGroupIdentity([{ taxCodes: [], patientNames: twoBoxes }], linked, 'p').blocking, false);
    assert.equal(evaluateDossierGroupIdentity([{ taxCodes: [], patientNames: twoBoxes }, { taxCodes: [], patientNames: [['xdemo', 'zcase']] }], linked, 'p').status, 'discordant_name');
    // Un'anagrafica senza nome completo non permette il confronto: resta la conferma.
    assert.equal(evaluateDossierGroupIdentity([{ taxCodes: [], patientNames: [['xdemo', 'zcase']] }], [{ id: 'p', taxCode: '', lastName: 'D’Ztest' }], 'p').blocking, false);
});

test('WUL-878 labeled prescriber blocks exclude only professional occurrences', () => {
    const patients = [{ id: 'pa', taxCode: CF_A }, { id: 'pb', taxCode: CF_B }];
    for (const block of [`Medico prescrittore\n${CF_B}`, `Medico prescrittore\nDott. Persona Sintetica\nCF: ${CF_B}`, `Codice fiscale del medico\n${CF_B}`, `Medico prescrittore\nCognome e nome del medico: Persona Sintetica\nCodice fiscale\n${CF_B}`]) {
        const codes = collectDossierTaxCodes(`Paziente CF ${CF_A}\n\n${block}`);
        assert.equal(evaluateDossierGroupIdentity([{ taxCodes: codes }], patients, 'pa').status, 'matched');
        const repeated = collectDossierTaxCodes(`${block}\n\nPaziente CF ${CF_B}\nPaziente CF ${CF_A}`);
        assert.equal(evaluateDossierGroupIdentity([{ taxCodes: repeated }], patients).status, 'mixed');
    }
});

test('a patient label inside a prescriber section stops professional attribution', () => {
    const patients = [{ id: 'pa', taxCode: CF_A }, { id: 'pb', taxCode: CF_B }];
    for (const label of ['Paziente: Persona Sintetica', 'Assistito: Persona Sintetica', 'Referto clinico', 'Referto Clinico', 'Paziente Persona Sintetica', 'Assistito Persona Sintetica']) {
        const taxCodes = collectDossierTaxCodes(`Paziente CF ${CF_A}\nMedico prescrittore\n${label}\nCF: ${CF_B}`);
        assert.equal(evaluateDossierGroupIdentity([{ taxCodes }], patients, 'pa').status, 'mixed');
    }
});

test('WUL-924: promemoria con CF paziente e prescrittore senza CF medico spiega il blocco e si sblocca dopo il Profilo', () => {
    const patients = [{ id: 'pa', taxCode: CF_A }, { id: 'pb', taxCode: CF_B }];
    const promemoria = { taxCodes: collectDossierTaxCodes(`Promemoria ricetta\nPaziente: Xdemo Zcase CF ${CF_A}\nTimbro: Dott. Sintetico ${CF_B}`) };
    const blocked = evaluateDossierGroupIdentity([promemoria], patients, 'pa', null);
    assert.equal(blocked.status, 'mixed');
    assert.equal(blocked.blocking, true);
    assert.equal(blocked.missingPhysicianTaxCode, true);
    assert.match(blocked.message, /Manca il tuo codice fiscale nel Profilo/u);
    const resolved = evaluateDossierGroupIdentity([promemoria], patients, 'pa', CF_B);
    assert.equal(resolved.status, 'matched');
    assert.equal(resolved.blocking, false);
    assert.equal(resolved.missingPhysicianTaxCode, undefined);
    const twoPatients = [
        { taxCodes: collectDossierTaxCodes(`Paziente: Xdemo Zcase\nCodice fiscale paziente: ${CF_A}`) },
        { taxCodes: collectDossierTaxCodes(`Paziente: Xset Zsample\nCodice fiscale paziente: ${CF_B}`) },
    ];
    const mixedPatients = evaluateDossierGroupIdentity(twoPatients, patients, 'pa', null);
    assert.equal(mixedPatients.blocking, true);
    assert.equal(mixedPatients.missingPhysicianTaxCode, undefined);
    assert.doesNotMatch(mixedPatients.message, /Manca il tuo codice fiscale nel Profilo/u);
    const onePdfTwoPatients = { taxCodes: collectDossierTaxCodes(`Paziente: Xdemo Zcase\nCodice fiscale paziente: ${CF_A}\nPaziente: Xset Zsample\nCodice fiscale paziente: ${CF_B}`) };
    assert.ok(onePdfTwoPatients.taxCodes.every((code) => code.role === 'patient_cf'));
    const mixedInOnePdf = evaluateDossierGroupIdentity([onePdfTwoPatients], patients, 'pa', null);
    assert.equal(mixedInOnePdf.blocking, true);
    assert.equal(mixedInOnePdf.missingPhysicianTaxCode, undefined);
    assert.doesNotMatch(mixedInOnePdf.message, /Manca il tuo codice fiscale nel Profilo/u);
});

test('WUL-925: three synthetic RefertoSpecialistico reports with specialist CF in header, footer, and signature match the patient', async () => {
    const { isValidItalianTaxCodeChecksum } = await import('./document-identity-resolution');
    const CF_SPEC = demoIdentifier(18);
    const CF_SPEC_2 = demoIdentifier(36);
    assert.equal(isValidItalianTaxCodeChecksum(CF_SPEC), true);
    assert.equal(isValidItalianTaxCodeChecksum(CF_SPEC_2), true);

    const patients = [{ id: 'pa', taxCode: CF_A }, { id: 'pb', taxCode: CF_B }];
    const headerReferto = [
        'Regione Lombardia - Sistema Socio Sanitario',
        'ASST Sintetica Nord - Presidio Ospedaliero',
        'U.O. Cardiologia',
        `Medico refertante: Dott. Xset Zsample - C.F.: ${CF_SPEC}`,
        '',
        'Dati assistito',
        'Cognome e nome: ZCASE XDEMO',
        'Data di nascita: 01/01/1980',
        'Luogo di nascita: MILANO (MI)',
        'Residenza: VIA SINTETICA 10, 20100 MILANO',
        `Codice fiscale: ${CF_A}`,
        'Data referto: 12/11/2026',
        'Referto: visita cardiologica nei limiti di norma.',
    ].join('\n');
    const footerReferto = [
        'Regione Lombardia - Fascicolo Sanitario',
        'RefertoSpecialistico',
        'Assistito: Xdemo Zcase',
        `C.F. assistito: ${CF_A}`,
        'Data referto: 14/11/2026',
        'Referto: ecocolordoppler cardiaco nella norma.',
        '',
        'Il medico',
        'Dott.ssa Enote Casoy',
        `C.F.: ${CF_SPEC_2}`,
    ].join('\n');
    const signatureReferto = [
        'RefertoSpecialistico - Fascicolo Sanitario Lombardia',
        'ASST Sintetica Sud - Ambulatorio Pneumologia',
        `Paziente: Xdemo Zcase - Codice fiscale paziente: ${CF_A}`,
        'Data referto: 18/11/2026',
        'Spirometria globale nella norma.',
        '',
        `Documento firmato digitalmente ai sensi del D.Lgs. 82/2005 da: ZSAMPLE XSET (CF: ${CF_SPEC})`,
    ].join('\n');

    const docs = [headerReferto, footerReferto, signatureReferto].map((text) => ({ taxCodes: collectDossierTaxCodes(text) }));
    for (const [index, doc] of docs.entries()) {
        assert.equal(evaluateDossierGroupIdentity([doc], patients, 'pa', null).status, 'matched', `referto ${index + 1}`);
        assert.equal(evaluateDossierGroupIdentity([doc], patients, 'pa', null).blocking, false, `referto ${index + 1}`);
        assert.deepEqual(evaluateDossierGroupIdentity([doc], patients, null, null).candidatePatientIds, ['pa'], `referto ${index + 1}`);
    }
    const groupEval = evaluateDossierGroupIdentity(docs, patients, 'pa', null);
    assert.equal(groupEval.status, 'matched');
    assert.equal(groupEval.blocking, false);
    assert.deepEqual(groupEval.documentPatientCodes, [CF_A]);
    assert.equal(groupEval.uncertainDocuments, undefined);
});

test('WUL-925: all specialist labels and layouts exclude only explicit professional occurrences', () => {
    const CF_SPEC = demoIdentifier(18);
    const patients = [{ id: 'pa', taxCode: CF_A }, { id: 'pb', taxCode: CF_B }];
    const positiveFragments = [
        `Firmato da: Dott. Xset Zsample - CF: ${CF_SPEC}`,
        `Firmato da: ZSAMPLE XSET (${CF_SPEC})`,
        `Firmato da:\nDott. Xset Zsample\nC.F.: ${CF_SPEC}`,
        `Firmato digitalmente da: ZSAMPLE XSET (CF: ${CF_SPEC})`,
        `Firmato digitalmente da: ZSAMPLE, XSET (CF: ${CF_SPEC})`,
        `Firmato digitalmente da: CF ${CF_SPEC}`,
        `Firmato digitalmente da: ZSAMPLE XSET serialNumber=TINIT-${CF_SPEC}`,
        `Firmato digitalmente da:\nZSAMPLE XSET\nCodice fiscale: ${CF_SPEC}`,
        `Firmato digitalmente da: ZSAMPLE XSET\nData firma: 15/11/2026\nCF: ${CF_SPEC}`,
        `Firma digitale: Dott. Xset Zsample - C.F. ${CF_SPEC}`,
        `Firma del medico: Dott. Xset Zsample (${CF_SPEC})`,
        `Medico refertante: Dott. Xset Zsample - C.F.: ${CF_SPEC}`,
        `Medico refertante\nDott. Xset Zsample\nCodice fiscale: ${CF_SPEC}`,
        `Specialista: Dott.ssa Enote Casoy (CF: ${CF_SPEC})`,
        `Specialista in Cardiologia\nDott.ssa Enote Casoy\nCF: ${CF_SPEC}`,
        `Dirigente medico: Dr. Xset Zsample - C.F. ${CF_SPEC}`,
        `Dirigente medico\nDott. Xset Zsample\nC.F.: ${CF_SPEC}`,
        `Il medico: Dott. Xset Zsample - Codice fiscale: ${CF_SPEC}`,
        `Il medico\nDott. Xset Zsample\n${CF_SPEC}`,
        `ASST Sintetica - U.O. Cardiologia - Medico refertante: Dott. Xset Zsample - CF ${CF_SPEC}`,
        `ASST Sintetica - U.O. Cardiologia - Dott. Xset Zsample (C.F. ${CF_SPEC})`,
        `ASST Sintetica - Presidio Nord\nU.O. Cardiologia\nDott. Xset Zsample\nC.F.: ${CF_SPEC}`,
        `Dott. Xset Zsample - C.F. ${CF_SPEC} - Medico refertante`,
        `Dott. Xset Zsample\nC.F.: ${CF_SPEC}\nDirigente medico`,
    ];

    for (const fragment of positiveFragments) {
        const codes = collectDossierTaxCodes(`Assistito: Xdemo Zcase\nCodice fiscale assistito: ${CF_A}\n\n${fragment}`);
        const evaluation = evaluateDossierGroupIdentity([{ taxCodes: codes }], patients, 'pa', null);
        assert.equal(evaluation.status, 'matched', fragment);
        assert.equal(evaluation.blocking, false, fragment);
        assert.deepEqual(evaluation.documentPatientCodes, [CF_A], fragment);
    }

    const negativeFragments = [
        `${CF_B}`,
        `C.F.: ${CF_B}`,
        `Dott. Xset Zsample\nC.F.: ${CF_B}`,
        `Firma: Xset Zsample (${CF_B})`,
        `Firmato da: Assistito Xset Zsample (${CF_B})`,
        `Firmato dal paziente Xset Zsample (CF: ${CF_B})`,
        `Firma del paziente: Xset Zsample (${CF_B})`,
        `Firmato digitalmente da:\nPaziente Persona Sintetica\nCF: ${CF_B}`,
        `Firmato digitalmente da:\nReferto clinico\nCF: ${CF_B}`,
        `ASST Sintetica - U.O. Cardiologia\nC.F.: ${CF_B}`,
        `ASST Sintetica - U.O. Cardiologia\nZsample Xset\nC.F.: ${CF_B}`,
        `ASST Sintetica - U.O. Cardiologia\nDott. Xset Zsample nato il 10/12/1985\nC.F.: ${CF_B}`,
        `ASST Sintetica - U.O. Cardiologia - Sig. Xset Zsample nato il 10/12/1985 C.F. ${CF_B}`,
        `Firmato digitalmente da: ZSAMPLE XSET (CF: ${CF_B})\nC.F.: ${CF_B}`,
        `Assistito: Xset Zsample (medico curante Dott. Casoy) - CF assistito: ${CF_B}`,
    ];

    for (const fragment of negativeFragments) {
        const codes = collectDossierTaxCodes(`Assistito: Xdemo Zcase\nCodice fiscale assistito: ${CF_A}\n\n${fragment}`);
        const evaluation = evaluateDossierGroupIdentity([{ taxCodes: codes }], patients, 'pa', null);
        assert.equal(evaluation.blocking, true, fragment);
        assert.equal(codes.some((code) => code.value === CF_B && code.explicitProfessional), false, fragment);
    }
});

test('WUL-925: explicit patient CF stays patient even next to physician words and blocks wrong patient', () => {
    const patients = [{ id: 'pa', taxCode: CF_A }, { id: 'pb', taxCode: CF_B }];
    const texts = [
        `Medico refertante: Dott. Casoy\nAssistito: Xset Zsample\nCodice fiscale assistito: ${CF_B}`,
        `Assistito: Xset Zsample (medico curante Dott. Casoy)\nCodice fiscale assistito: ${CF_B}`,
        `Assistito: Xset Zsample\nC.F.: ${CF_B}\nMedico refertante: Dott. Casoy`,
        `Firmato da: Dott. Casoy\nPaziente: Xset Zsample\nCodice fiscale paziente: ${CF_B}`,
    ];
    for (const text of texts) {
        const codes = collectDossierTaxCodes(text);
        assert.equal(codes.length, 1, text);
        assert.equal(codes[0].role, 'patient_cf', text);
        assert.equal(codes[0].explicitProfessional, undefined, text);
        assert.equal(evaluateDossierGroupIdentity([{ taxCodes: codes }], patients, 'pa').status, 'discordant', text);
        assert.equal(evaluateDossierGroupIdentity([{ taxCodes: codes }], patients, 'pb').status, 'matched', text);
    }
});

test('WUL-925: uncertain CF role isolates the single document instead of marking the coherent group mixed', () => {
    const CF_SPEC = demoIdentifier(18);
    const CF_UNCERTAIN = demoIdentifier(36);
    const patients = [{ id: 'pa', taxCode: CF_A }, { id: 'pb', taxCode: CF_B }];
    const coherentA = {
        key: 's1',
        fileName: 'referto-cardio.pdf',
        taxCodes: collectDossierTaxCodes(`Assistito codice fiscale ${CF_A}\nFirmato digitalmente da: ZSAMPLE XSET (CF: ${CF_SPEC})`),
    };
    const coherentB = {
        key: 's2',
        fileName: 'esami.pdf',
        taxCodes: collectDossierTaxCodes(`Paziente: Xdemo Zcase\nCodice fiscale paziente: ${CF_A}`),
    };
    const uncertainDoc = {
        key: 's3',
        fileName: 'referto-dubbio.pdf',
        taxCodes: collectDossierTaxCodes(`Assistito codice fiscale ${CF_A}\nCodice sconosciuto ${CF_UNCERTAIN}`),
    };

    const suggested = evaluateDossierGroupIdentity([coherentA, coherentB, uncertainDoc], patients, null, null);
    assert.equal(suggested.status, 'suggested');
    assert.equal(suggested.blocking, false);
    assert.deepEqual(suggested.candidatePatientIds, ['pa']);
    assert.deepEqual(suggested.documentPatientCodes, [CF_A]);
    assert.equal(suggested.uncertainDocuments?.length, 1);
    assert.equal(suggested.uncertainDocuments?.[0].key, 's3');
    assert.equal(suggested.uncertainDocuments?.[0].fileName, 'referto-dubbio.pdf');
    assert.deepEqual(suggested.uncertainDocuments?.[0].codes, [CF_UNCERTAIN]);

    const matched = evaluateDossierGroupIdentity([coherentA, coherentB, uncertainDoc], patients, 'pa', null);
    assert.equal(matched.status, 'matched');
    assert.equal(matched.blocking, false);
    assert.equal(matched.uncertainDocuments?.length, 1);
    assert.equal(matched.uncertainDocuments?.[0].index, 2);

    const wrongPatient = evaluateDossierGroupIdentity([coherentA, coherentB, uncertainDoc], patients, 'pb', null);
    assert.equal(wrongPatient.status, 'discordant');
    assert.equal(wrongPatient.blocking, true);

    const confirmed = evaluateDossierGroupIdentity(
        [coherentA, coherentB, { ...uncertainDoc, confirmedUncertainCodes: [CF_UNCERTAIN] }],
        patients,
        'pa',
        null,
    );
    assert.equal(confirmed.status, 'matched');
    assert.equal(confirmed.blocking, false);
    assert.equal(confirmed.uncertainDocuments, undefined);

    const twoPatientsDoc = {
        key: 's4',
        fileName: 'altro-paziente.pdf',
        taxCodes: collectDossierTaxCodes(`Assistito codice fiscale ${CF_B}`),
    };
    const stillMixed = evaluateDossierGroupIdentity(
        [coherentA, { ...twoPatientsDoc, confirmedUncertainCodes: [CF_B] }],
        patients,
        'pa',
        null,
    );
    assert.equal(stillMixed.status, 'mixed');
    assert.equal(stillMixed.blocking, true);
    assert.equal(stillMixed.uncertainDocuments, undefined);
});

test('WUL-926: paper prescription physician_stamp and white electronic prescription prescriber_block match the patient', () => {
    const patients = [{ id: 'pa', taxCode: CF_A }, { id: 'pb', taxCode: CF_B }];
    const indent = ' '.repeat(87);
    const stamped = `Ricetta cartacea\nAssistito codice fiscale ${CF_A}\n\n${indent}Dott. QADD CASON\n${indent}CF: ${CF_B}`;
    const stampCodes = collectDossierTaxCodes(stamped);
    assert.deepEqual(
        stampCodes.map((entry) => [entry.value, entry.role, entry.explicitProfessional ?? false, entry.professionalLabelScope ?? null]),
        [
            [CF_A, 'patient_cf', false, null],
            [CF_B, 'professional_cf', true, 'physician_stamp'],
        ],
    );
    const stampMatched = evaluateDossierGroupIdentity([{ taxCodes: stampCodes }], patients, 'pa', null);
    assert.equal(stampMatched.status, 'matched');
    assert.equal(stampMatched.blocking, false);
    const stampSuggested = evaluateDossierGroupIdentity([{ taxCodes: stampCodes }], patients, null, null);
    assert.equal(stampSuggested.status, 'suggested');
    assert.deepEqual(stampSuggested.candidatePatientIds, ['pa']);

    const repeatedStampCodes = collectDossierTaxCodes(`${stamped}\nAssistito codice fiscale ${CF_B}`);
    const repeatedStampEval = evaluateDossierGroupIdentity([{ taxCodes: repeatedStampCodes }], patients, 'pa', null);
    assert.equal(repeatedStampEval.status, 'mixed');
    assert.equal(repeatedStampEval.blocking, true);

    const whitePrescription = [
        'Prescrizione di farmaci non a carico del SSN - Ricetta Bianca Elettronica - Promemoria per il paziente',
        'NRBE            CODICE FISCALE PAZIENTE            PIN-NRBE',
        `                ${CF_A}                   00000`,
        'COGNOME E NOME DEL MEDICO: MEDICO SINTETICO             CODICE FISCALE',
        'INDIRIZZO DELLO STUDIO E NUMERO DI TELEFONO: Via di Prova 100',
        'Citta di Prova XX, tel. 0000000000',
        `SPECIALIZZAZIONE: Continuita assistenziale              ${CF_B}`,
    ].join('\n\n');
    const whiteCodes = collectDossierTaxCodes(whitePrescription);
    assert.deepEqual(
        whiteCodes.map((entry) => [entry.value, entry.role, entry.professionalLabelScope ?? null]),
        [
            [CF_A, 'patient_cf', null],
            [CF_B, 'professional_cf', 'prescriber_block'],
        ],
    );
    const whiteMatched = evaluateDossierGroupIdentity([{ taxCodes: whiteCodes }], patients, 'pa', null);
    assert.equal(whiteMatched.status, 'matched');
    assert.equal(whiteMatched.blocking, false);
    const whiteTwoCodes = collectDossierTaxCodes(whitePrescription.replace('Via di Prova 100', `Via di Prova 100 ${CF_A}`));
    assert.equal(whiteTwoCodes.some((entry) => entry.professionalLabelScope === 'prescriber_block'), false);
    const whiteWrong = evaluateDossierGroupIdentity([{ taxCodes: whiteCodes }], patients, 'pb', null);
    assert.equal(whiteWrong.status, 'discordant');
    assert.equal(whiteWrong.blocking, true);
});

test('promemoria SSN: assistito tra asterischi dopo PROV e medico con etichetta esplicita', () => {
    const patients = [{ id: 'pa', taxCode: CF_A }, { id: 'pb', taxCode: CF_B }];
    const third = demoIdentifier(45);
    const promemoria = ({ heading = 'SERVIZIO SANITARIO NAZIONALE', doctorLabel = 'CODICE FISCALE DEL MEDICO: ', extra = '' } = {}) => [
        heading, '', '       REGIONE DI PROVA', '     *00XXXXXXXX*      *0300A*      *0000000000*', '',
        "COGNOME E NOME/ INIZIALI DELL'ASSISTITO: PAZIENTE SINTETICO", '', '',
        `INDIRIZZO: VIA DI PROVA, 1     CAP: 00000    CITTA': CITTA DI PROVA     PROV: XX     *${CF_A}*`, '',
        'ESENZIONE: ---     SIGLA PROVINCIA: XX', '00.00.0 (0000000.00) - PRESTAZIONE DI PROVA     1     ---',
        `${extra}N.CONFEZIONI/PRESTAZIONI: 1     TIPO RICETTA: Assist. SSN     DATA: 01/12/2026     ${doctorLabel}${CF_B}`,
        'CODICE AUTENTICAZIONE: 000     COGNOME E NOME DEL MEDICO: MEDICO SINTETICO', '',
    ].join('\n');
    const roles = (text: string) => collectDossierTaxCodes(text).map((entry) => [entry.value, entry.role, entry.professionalLabelScope ?? null]);
    const evaluate = (text: string) => evaluateDossierGroupIdentity([{ taxCodes: collectDossierTaxCodes(text) }], patients, 'pa', null);

    assert.deepEqual(roles(promemoria()), [[CF_A, 'patient_cf', null], [CF_B, 'professional_cf', 'prescriber_block']]);
    assert.deepEqual(roles(promemoria().replaceAll('\n', '\r\n')), roles(promemoria()));
    assert.equal(evaluate(promemoria()).status, 'matched');
    assert.equal(evaluateDossierGroupIdentity([{ taxCodes: collectDossierTaxCodes(promemoria()) }], patients, 'pb', null).blocking, true);

    const fermi = {
        'medico senza etichetta': promemoria({ doctorLabel: '' }),
        'terzo codice': promemoria({ extra: `NOTE: ${third}\n` }),
        'medico anche come assistito': promemoria({ extra: `CF paziente: ${CF_B}\n` }),
        'senza intestazione SSN': promemoria({ heading: 'DOCUMENTO' }),
    };
    for (const [label, text] of Object.entries(fermi)) {
        const identity = evaluate(text);
        assert.notEqual(identity.status, 'matched', label);
    }
    assert.deepEqual(roles(promemoria().replace(`*${CF_A}*`, `*${CF_B}*`)).filter(([, role]) => role === 'patient_cf'), []);
    const brokenChecksum = `${CF_A.slice(0, 15)}${CF_A.endsWith('A') ? 'B' : 'A'}`;
    for (const text of [promemoria().replace("COGNOME E NOME/ INIZIALI DELL'ASSISTITO", 'NOMINATIVO'), promemoria().replace(`*${CF_A}*`, `*${brokenChecksum}*`),
        promemoria().replace(`MEDICO: ${CF_B}`, `MEDICO: ${CF_B.slice(0, 15)}${CF_B.endsWith('A') ? 'B' : 'A'}`)]) {
        assert.deepEqual(roles(text).filter(([, role]) => role === 'patient_cf'), []);
    }
    assert.deepEqual(roles(promemoria({ extra: `INDIRIZZO: VIA DI PROVA, 2     PROV: XX     *${third}*\n` }))
        .filter(([, role]) => role === 'patient_cf'), []);
});

test('diagnosi e ICD separano il nome dalla provenienza e scartano i soli metadati', () => {
    for (const prefix of ['', 'ICD-10 E11 ']) {
        for (const suffix of [', documentato dal referto', ' · Documentato 03/07/2025', '; data del documento 03/07/2025']) {
            const diagnoses = candidates('Diagnosi: ' + prefix + 'Diabete mellito di tipo 2' + suffix).filter(f => f.kind === 'diagnosis');
            assert.deepEqual(diagnoses.map(f => f.values.description), ['Diabete mellito di tipo 2']);
            assert.equal(diagnoses[0]?.values.date, '2025-03-01');
        }
        assert.deepEqual(candidates('Diagnosi: ' + prefix + 'Documentato 29/10/2026; data del documento 29/10/2026').filter(f => f.kind === 'diagnosis'), []);
    }
    const cleanFact = candidates('Diagnosi: Ipertensione arteriosa').find(f => f.kind === 'diagnosis');
    assert.ok(cleanFact);
    const presence = currentPresence(cleanFact, 'doc#1', {
        diagnoses: [{ description: 'Ipertensione arteriosa · Documentato 03/07/2025' }],
        exemptions: [], therapies: [], observations: [], entries: [], servicePrescriptions: [], prostheticPrescriptions: [],
    });
    assert.equal(presence?.status, 'already_present');
});

test('confronta tutte le corrispondenze in scheda prima di dichiarare un dato già presente', () => {
    const day = '2025-02-04';
    const diagnosis = { description: 'Emicrania', code: '8A80.Z', system: 'ICD-11' };
    const observation = { display: 'Esempio', code: '1234-5', observedAt: day, value: '<4', unitCode: 'mg/L' };
    const drug = { drugName: 'Prodotto Esempio', activePrinciple: 'Alfa', dosage: '2 mg', status: 'active', startDate: day };
    const service = { serviceName: 'Visita', requestReference: 'R1', prescribedAt: day, priority: 'D', clinicalQuestion: 'Quesito A' };
    const device = { description: 'Ausilio A', prescribedAt: day, status: 'prescribed', isoCode: '03.01' };
    const current = {
        diagnoses: [diagnosis, { description: 'Esito senza codice' }], exemptions: ['021'],
        observations: [{ id: '1', ...observation }, { id: '2', ...observation, value: '4' }],
        therapies: [{ id: '3', ...drug }, { id: '4', ...drug, dosage: '5 mg' }],
        servicePrescriptions: [{ id: '5', ...service }], prostheticPrescriptions: [{ id: '6', ...device }],
        entries: [{ id: '7', dossierFactRef: 'vecchio#p', date: day, scaleName: 'Esempio', scaleTotal: '2', scaleMax: '10' }],
    };
    const esito = (kind: DossierFact['kind'], v: Record<string, string>) => reconcileDossierFacts([
        { documentKey: 'nuovo', documentDate: day, facts: [fact(kind, v, 'x')] },
    ], current).get('nuovo#x')?.status;
    assert.equal(esito('diagnosis', diagnosis), 'already_present');
    assert.equal(esito('diagnosis', { description: diagnosis.description }), 'already_present');
    assert.equal(esito('diagnosis', { ...diagnosis, description: 'Esito senza codice', code: 'BA00.Z' }), 'conflict');
    assert.equal(esito('diagnosis', { ...diagnosis, code: '8A80.0' }), 'conflict');
    assert.equal(esito('therapy', drug), 'conflict');
    assert.equal(esito('therapy', { ...drug, drugName: 'Alfa', activePrinciple: '' }), 'conflict');
    assert.equal(esito('observation', observation), 'conflict');
    assert.equal(esito('observation', { ...observation, code: '1234-6' }), 'conflict');
    assert.equal(esito('observation', { ...observation, code: '' }), 'conflict');
    assert.equal(esito('observation', { ...observation, observedAt: '2025-02-05' }), 'new');
    assert.equal(esito('service_prescription', { ...service, clinicalQuestion: 'Quesito B' }), 'conflict');
    assert.equal(esito('service_prescription', { ...service, requestReference: 'R2' }), 'conflict');
    assert.equal(esito('prosthetic', { ...device, description: 'Ausilio B' }), 'conflict');
    assert.equal(esito('prosthetic', device), 'already_present');
    assert.equal(esito('exemption', { code: '021' }), 'already_present');
    const scala = { date: day, scaleName: 'Esempio', scaleTotal: '2', scaleMax: '10' };
    assert.equal(esito('reported_scale', scala), 'already_present');
    assert.equal(esito('reported_scale', { ...scala, scaleMax: '12' }), 'conflict');
    assert.equal(esito('reported_scale', { ...scala, date: '2025-02-05' }), 'new');
});

test('fonti incrociate: descrizione, codice, principio attivo e riferimento convergono senza perdere le differenze', () => {
    const day = '2025-02-04';
    const candidati = [
        fact('diagnosis', { description: 'Emicrania', code: '8A80.Z', system: 'ICD-11' }, 'dx'),
        fact('therapy', { drugName: 'Esempio', activePrinciple: 'Alfa', dosage: '5 mg', status: 'active', startDate: day }, 'rx'),
        fact('observation', { code: '1234-5', display: 'Parametro A', observedAt: day, value: '1', unitCode: 'mg/L' }, 'lab'),
        fact('service_prescription', { serviceName: 'Visita A', requestReference: 'A', prescribedAt: day }, 'sp'),
        fact('prosthetic', { description: 'Dispositivo A', isoCode: '03.22', prescribedAt: day }, 'pr'),
    ];
    const varianti = [{ code: '8A80.0' }, { drugName: 'Alfa', activePrinciple: '', dosage: '15 mg' },
        { code: '1234-6' }, { requestReference: 'B' }, { description: 'Dispositivo B' }];
    const risultati = reconcileDossierFacts([
        { documentKey: 'a', documentDate: day, facts: candidati },
        { documentKey: 'b', documentDate: day, facts: candidati.map((f, i) => fact(f.kind, Object.assign({}, f.values, varianti[i]), f.factId)) },
    ], { diagnoses: [], therapies: [], observations: [], servicePrescriptions: [], prostheticPrescriptions: [], entries: [], exemptions: [] });
    for (const f of candidati) {
        assert.equal(risultati.get('b#' + f.factId)?.status, 'conflict', f.kind);
        assert.deepEqual(risultati.get('b#' + f.factId)?.relatedFactRefs, ['a#' + f.factId]);
    }
});

test('una chiave ereditata non è una categoria clinica e un record malformato non è riconciliabile', () => {
    const d = fact('diagnosis', { description: 'Emicrania' });
    const base = record({ facts: [d] });
    const read = (patch: object) => readDossierRecord(JSON.stringify({ dossier: { ...base, ...patch } })).status;
    assert.equal(read({}), 'present');
    for (const patch of [{ kind: 'constructor' }, { kind: '__proto__' }, { kind: 'toString' }, { origin: 'parser:cda' },
        { decidedBy: 'manual' }, { recordId: null }, { decision: 'active' }, { values: { code: 4 } }]) {
        assert.equal(read({ facts: [{ ...d, ...patch }] }), 'invalid', JSON.stringify(patch));
    }
    const separation = { parentSha256: 'c'.repeat(64), confirmedAt: '2025-01-02', parentPages: [1, 2] };
    assert.equal(read({ separation }), 'present');
    for (const patch of [{ parentSha256: base.source.sha256 }, { confirmedAt: 'x' }, { parentPages: [] },
        { parentPages: [1, 1] }, { parentPages: [2, 1] }, { parentPages: [0] }, { parentPages: [1.5] }]) {
        assert.equal(read({ separation: { ...separation, ...patch } }), 'invalid');
    }
});

test('un codice in comune non nasconde dosi, descrizioni o intervalli diversi', () => {
    const day = '2025-04-05';
    const drug = { drugName: 'A', atc: 'Z99XX00', dosage: '1 mg', status: 'active', startDate: day };
    const dx = { code: '8A80.Z', system: 'ICD-11', description: 'Emicrania' };
    const lab = { display: 'Parametro A', code: '1234-5', value: '3', unitCode: 'mg/L', observedAt: day, refHigh: '4' };
    const current = { diagnoses: [dx], therapies: [{ id: '1', ...drug }], observations: [{ id: '2', ...lab }],
        entries: [], servicePrescriptions: [], prostheticPrescriptions: [], exemptions: [] };
    const result = reconcileDossierFacts([{ documentKey: 'd', documentDate: day, facts: [
        fact('therapy', { ...drug, drugName: 'B', dosage: '4 mg' }, 't'),
        fact('diagnosis', { ...dx, description: 'Voce diversa' }, 'd'),
        fact('observation', { ...lab, refHigh: '5' }, 'o'),
    ] }], current);
    assert.deepEqual([...result.values()].map(v => v.status), ['conflict', 'conflict', 'conflict']);
    const alternate = fact('therapy', { ...drug, drugName: 'Other', atc: 'z99xx00' }, 'alt');
    const byAtc = reconcileDossierFacts([{ documentKey: 'a', documentDate: day, facts: [alternate] }], current);
    assert.equal(byAtc.get('a#alt')?.status, 'conflict');
});

test('una riga non leggibile impedisce la riconciliazione automatica soltanto nella categoria interessata', () => {
    const day = '2025-04-05';
    const therapy = { drugName: 'Esempio', dosage: '5 mg', startDate: day, status: 'active' };
    for (const locked of ['ENC:synthetic:1', 'ENC2:synthetic:2', '[LOCKED DATA]']) {
        const current = { diagnoses: [{ description: 'Esempio' }], therapies: [{ ...therapy, id: '1', drugName: locked }],
            observations: [], entries: [], servicePrescriptions: [], prostheticPrescriptions: [], exemptions: [] };
        const result = reconcileDossierFacts([{ documentKey: 'd', documentDate: day, facts: [
            fact('therapy', therapy, 't'), fact('diagnosis', { description: 'Esempio' }, 'd'),
        ] }], current);
        assert.equal(result.get('d#t')?.status, 'conflict');
        assert.equal(result.get('d#d')?.status, 'already_present');
    }
});

test('le voci narrative si riconoscono dal collegamento al Diario, le esenzioni dal codice', () => {
    const kinds: DossierFact['kind'][] = ['anamnesis', 'assessment', 'imaging_report', 'invalidity', 'care_context', 'document_entry'];
    const facts = kinds.map(kind => fact(kind, { text: 'Testo dimostrativo', date: '2025-01-01' }, kind));
    facts.push(fact('exemption', { code: 'E01' }, 'exemption'));
    const documents = ['primo', 'secondo'].map(documentKey => ({ documentKey, documentDate: '2025-01-01', facts }));
    const results = reconcileDossierFacts(documents, {
        entries: kinds.map(id => ({ id, dossierFactRef: 'primo#' + id })), exemptions: ['e01'],
        diagnoses: [], therapies: [], observations: [], servicePrescriptions: [], prostheticPrescriptions: [],
    });
    for (const kind of kinds) {
        assert.equal(results.get('primo#' + kind)?.status, 'already_present', kind);
        assert.equal(results.get('secondo#' + kind)?.status, 'new', kind);
    }
    for (const doc of documents) assert.equal(results.get(doc.documentKey + '#exemption')?.status, 'already_present');
});
