import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
    cdaDocumentDateEvidenceSchema, cdaDocumentDateForNarrative, cdaDocumentDateLocator, cdaFactUsesVerifiedDocumentDate,
    findCdaDocumentDateEvidence, sameCdaDocumentDateEvidence,
} from './dossier-cda-date';
import { extractDossierSourceBytes } from './dossier-extraction-host';
import { cdaDossierFacts, cdaFactIsSupported, dossierCdaReferences } from './dossier-cda-facts';
import { dossierFactBlockers, splitDossierUnits } from './dossier-import';
import { dossierPagedMap, dossierStepId, dossierStepPageStatus } from './dossier-step-map';
import { CDA_SUBJECT, CDA_XML, syntheticCdaPdf } from './fixtures/pdf-cda-fixture';
import { extractPdfCda } from './pdf-cda-extraction';
import { cdaFactEvidenceSchema, cdaPassageId, linkCdaPagePassages, type StructuredCda } from './pdf-cda-source';

const DAY = '2024-02-29';
const VALUE = '20240229233005.1234-0500';
const PATH = '/ClinicalDocument[1]/effectiveTime[1]/@value';
const PDF_SHA = 'a'.repeat(64);
const XML_SHA = 'b'.repeat(64);
const NARRATIVE = 'Conclusione sintetica per la revisione.';
const PRINTED = 'Data del referto: 29/02/2024';
const BOUNDS = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };
const section = { path: '/ClinicalDocument[1]/component[1]/structuredBody[1]/component[1]/section[1]',
    title: 'Conclusione', narrative: NARRATIVE, codes: [] };
const cda: StructuredCda = {
    status: 'structured', sourceSha256: PDF_SHA, attachmentSha256: XML_SHA, title: 'Sintetico',
    patient: { identifiers: [], firstName: 'Ada', lastName: 'Sintetica', birthTime: null },
    documentDate: { day: DAY, value: VALUE, path: PATH }, sections: [section],
};

function map(...lines: string[][]) {
    return dossierPagedMap(PDF_SHA, lines.map((texts, index) => {
        const page = index + 1;
        const steps = texts.map((text, ordinal) => ({ id: dossierStepId(PDF_SHA, page, ordinal + 1), text, bounds: BOUNDS }));
        return { page, steps, status: dossierStepPageStatus(steps) };
    }));
}

function header(elements: string) {
    return CDA_XML.replace('  <title>', `  ${elements}<title>`);
}

test('il lettore accetta il giorno locale da un unico effectiveTime direttamente nella radice', async () => {
    const extracted = await extractPdfCda(await syntheticCdaPdf([header(`<effectiveTime value="${VALUE}"/>`)]));
    assert.equal(extracted.status, 'structured');
    assert.deepEqual(extracted.documentDate, { day: DAY, value: VALUE, path: PATH });
    const dateOnly = await extractPdfCda(await syntheticCdaPdf([header('<effectiveTime value="20240229"/>')]));
    assert.equal(dateOnly.status, 'structured');
    assert.equal(dateOnly.documentDate?.day, DAY);
});

test('date XML mancanti, ambigue, fuori percorso e non valide lasciano disponibile la narrativa', async () => {
    const candidates = [
        '<effectiveTime value="202402"/>',
        '<effectiveTime value="20230229"/>',
        '<effectiveTime value="202402292400"/>',
        '<effectiveTime value="20240229125959+1460"/>',
        '<effectiveTime value="20240229&#10;"/>',
        '<effectiveTime value="20240229" nullFlavor="UNK"/>',
        '<effectiveTime value="20240229"><low value="20240228"/></effectiveTime>',
        '<effectiveTime value="20240229"/><effectiveTime value="20240229"/>',
        '<effectiveTime value="20240229"/><effectiveTime value="20240301"/>',
        '<alien:effectiveTime xmlns:alien="urn:example:synthetic" value="20240229"/>',
        '<author><effectiveTime value="20240229"/></author>',
        '',
    ];
    for (const elements of candidates) {
        const extracted = await extractPdfCda(await syntheticCdaPdf([header(elements)]));
        assert.equal(extracted.status, 'structured', elements);
        assert.equal(extracted.documentDate, undefined, elements);
    }
    const ambiguous = header('<effectiveTime value="20240229"/>').replace(CDA_SUBJECT, CDA_SUBJECT.repeat(2));
    assert.deepEqual(await extractPdfCda(await syntheticCdaPdf([ambiguous])), { status: 'abstained', reason: 'ambiguous_identity' });
});

test('la mappa di produzione riscontra separatamente narrativa e giorno di creazione', async () => {
    const xml = header(`<effectiveTime value="${VALUE}"/>`)
        .replace('Passo <content>sintetico</content>. Valore XQ-17. Data referto: 10/01/2025.', NARRATIVE);
    const original = await syntheticCdaPdf([xml], [PRINTED, NARRATIVE, 'Data prelievo: 28/02/2024']);
    const source = await extractDossierSourceBytes(original);
    assert.equal(source.status, 'extracted');
    assert.equal(source.cda?.status, 'structured');
    const sectionId = cdaPassageId(source.cda, source.cda.sections[0]);
    const sectionCitation = linkCdaPagePassages(source.cda, source.stepMap).get(sectionId);
    const documentDate = cdaDocumentDateForNarrative(findCdaDocumentDateEvidence(source.cda, source.stepMap), NARRATIVE);
    assert.ok(sectionCitation);
    assert.ok(documentDate);
    assert.notEqual(documentDate.pdf.stepId, sectionCitation.stepId);
    assert.equal(documentDate.pdf.page, 1);
    assert.equal(documentDate.pdf.text, '29/02/2024');
    const sourceSha256 = createHash('sha256').update(original).digest('hex');
    const attachmentSha256 = createHash('sha256').update(xml).digest('hex');
    assert.deepEqual(documentDate.xml, { sourceSha256, attachmentSha256, day: DAY, path: PATH, value: VALUE });
    assert.equal(cdaDocumentDateLocator(source.cda), `cda2:v1:${sourceSha256}:${attachmentSha256}:${PATH}`);
    assert.ok(cdaFactEvidenceSchema.safeParse({ sectionId, ...sectionCitation, documentDate }).success);
    assert.ok(cdaFactEvidenceSchema.safeParse({ sectionId, ...sectionCitation }).success);
    const { units } = splitDossierUnits(source.markdown, 1);
    const [proposal] = cdaDossierFacts(source.cda, source.stepMap, source.markdown, units, []);
    assert.equal(proposal.decision, 'pending');
    assert.equal(proposal.values.date, DAY);
    assert.deepEqual(proposal.cdaEvidence?.documentDate, documentDate);
    assert.deepEqual(dossierFactBlockers(proposal), []);
    const references = dossierCdaReferences(source.cda, source.stepMap);
    const accepted = { ...proposal, decision: 'accepted' } as const;
    assert.equal(cdaFactIsSupported(accepted, source.cda, source.markdown, units, references.sections, references.documentDate), true);
    assert.equal(cdaFactIsSupported(accepted, source.cda, source.markdown, units, references.sections), false);
    assert.equal(cdaFactIsSupported({ ...accepted, cdaEvidence: { sectionId, ...sectionCitation } },
        source.cda, source.markdown, units, references.sections, references.documentDate), false);
    const fact = { kind: 'document_entry', origin: 'parser:cda', values: { date: DAY },
        cdaEvidence: { sectionId, ...sectionCitation, documentDate } } as const;
    assert.equal(cdaFactUsesVerifiedDocumentDate(fact, NARRATIVE, documentDate), true);
    assert.equal(cdaFactUsesVerifiedDocumentDate({ ...fact, kind: 'observation' }, NARRATIVE, documentDate), false);
    assert.equal(cdaFactUsesVerifiedDocumentDate({ ...fact, origin: 'prepared' }, NARRATIVE, documentDate), false);
    assert.equal(cdaFactUsesVerifiedDocumentDate({ ...fact, values: { date: '2024-03-01' } }, NARRATIVE, documentDate), false);
    assert.equal(cdaFactUsesVerifiedDocumentDate({ ...fact, cdaEvidence: { sectionId, ...sectionCitation } }, NARRATIVE, documentDate), false);
});

test('il riscontro PDF si astiene su cifre illeggibili, ripetizioni, conflitti, ruoli e mappe inaffidabili', () => {
    assert.ok(findCdaDocumentDateEvidence(cda, map([NARRATIVE, 'Data emissione 2024-02-29'])));
    const unsafe = [
        map([NARRATIVE, 'Data referto: 29/02/2O24']),
        map([NARRATIVE, PRINTED, '29.02.2024']),
        map([NARRATIVE, `${PRINTED} 2024-02-29`]),
        map([NARRATIVE, PRINTED], ['Data documento: 01/03/2024']),
        map([NARRATIVE, 'Data documento: 01/03/2024']),
        map([NARRATIVE, 'Data documento', '29/02/2024']),
        map([NARRATIVE, 'Data di nascita: 29/02/2024']),
        map([NARRATIVE, 'Data prelievo: 29/02/2024']),
        map([NARRATIVE, 'Data visita: 29/02/2024']),
        map([NARRATIVE, '29/02/2024']),
        map([NARRATIVE, PRINTED], []),
        { ...map([NARRATIVE, PRINTED]), coverage: 'partial' as const },
        { ...map([NARRATIVE, PRINTED]), sourceSha256: 'c'.repeat(64) },
    ];
    for (const steps of unsafe) assert.equal(findCdaDocumentDateEvidence(cda, steps), undefined, JSON.stringify(steps.pages));
    assert.equal(findCdaDocumentDateEvidence({ status: 'abstained', reason: 'discordant_identity' }, map([NARRATIVE, PRINTED])), undefined);
});

test('narrativa con una data propria e prove modificate non possono usare il ripiego', () => {
    const proof = findCdaDocumentDateEvidence(cda, map([NARRATIVE, PRINTED]));
    assert.ok(proof);
    assert.equal(cdaDocumentDateForNarrative(proof, NARRATIVE), proof);
    for (const narrative of ['Conclusione del 29 febbraio 2024', 'Esame il 2.3.24', 'Data prelievo: 29/02/2O24']) {
        assert.equal(cdaDocumentDateForNarrative(proof, narrative), undefined);
    }
    const corrupted = [
        { ...proof, xml: { ...proof.xml, attachmentSha256: 'd'.repeat(64) } },
        { ...proof, xml: { ...proof.xml, sourceSha256: 'c'.repeat(64) } },
        { ...proof, xml: { ...proof.xml, value: '202402291200' } },
        { ...proof, pdf: { ...proof.pdf, page: 2 } },
        { ...proof, pdf: { ...proof.pdf, start: 0 } },
        { ...proof, pdf: { ...proof.pdf, bounds: { ...proof.pdf.bounds, x: 0.5 } } },
    ];
    assert.equal(sameCdaDocumentDateEvidence(proof, structuredClone(proof)), true);
    for (const item of corrupted) assert.equal(sameCdaDocumentDateEvidence(item, proof), false);
    assert.equal(sameCdaDocumentDateEvidence(proof, undefined), false);
    assert.equal(cdaDocumentDateEvidenceSchema.safeParse({ ...proof, xml: { ...proof.xml, path: '/ClinicalDocument[1]/author[1]' } }).success, false);
    assert.equal(cdaDocumentDateEvidenceSchema.safeParse({ ...proof, pdf: { ...proof.pdf, text: '28/02/2024' } }).success, false);
});
