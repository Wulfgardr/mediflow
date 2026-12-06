import assert from 'node:assert/strict';
import test from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { cdaDossierFacts, cdaFactIsSupported } from './dossier-cda-facts';
import { extractDossierSourceBytes } from './dossier-extraction-host';
import { splitDossierUnits, type DossierFact } from './dossier-import';
import { DOSSIER_MAP_MAX_CONTENT_BYTES, DOSSIER_MAP_MAX_PAGES, DOSSIER_MAP_MAX_STEPS } from './dossier-step-map';
import { CDA_NARRATIVE, CDA_XML, syntheticCdaPdf } from './fixtures/pdf-cda-fixture';
import { cdaFactEvidenceSchema, cdaPassageId, linkCdaPagePassages, type CdaPdfSteps } from './pdf-cda-source';

const opening = 'Passo sintetico.';
const middle = 'Valore XQ-17.';
const ending = 'Data referto: 10/01/2025.';

async function extract(bytes: Uint8Array) {
    const extraction = await extractDossierSourceBytes(bytes);
    assert.equal(extraction.status, 'extracted');
    const { cda, stepMap: map, markdown: text } = extraction;
    assert.equal(cda?.status, 'structured');
    assert.equal(map?.kind, 'paged');
    const { units } = splitDossierUnits(text, map.pages.length);
    return { cda, map, text, units };
}

async function placedCdaPdf(pages: readonly (readonly { text: string; x: number; y: number }[])[], xml = CDA_XML) {
    const pdf = await PDFDocument.create({ updateMetadata: false });
    for (const lines of pages) {
        const page = pdf.addPage();
        for (const { text, x, y } of lines) page.drawText(text, { x, y, size: 12 });
    }
    await pdf.attach(new TextEncoder().encode(xml), 'parte.bin');
    return pdf.save();
}

test('proposes a pending CDA fact with the ordered boxes of three PDF lines and validates each box on application', async () => {
    const { cda, map, text, units } = await extract(await syntheticCdaPdf([CDA_XML], [opening, middle, ending]));
    const [first, second, third] = map.pages[0].steps;
    assert.deepEqual(map.pages[0].steps.map((step) => step.text), [opening, middle, ending]);
    const [fact, ...others] = cdaDossierFacts(cda, map, text, units, []);
    assert.deepEqual(others, []);
    assert.equal(fact?.decision, 'pending');
    assert.equal(fact.origin, 'parser:cda');
    assert.equal(fact.values.text, CDA_NARRATIVE);
    const citation = cdaFactEvidenceSchema.parse(fact.cdaEvidence);
    const cited = (step: typeof first) => ({ stepId: step.id, bounds: step.bounds });
    assert.deepEqual(citation, {
        sectionId: cdaPassageId(cda, cda.sections[0]),
        page: 1,
        ...cited(first),
        additionalSteps: [
            { ...cited(second), narrativeStart: opening.length + 1 },
            { ...cited(third), narrativeStart: opening.length + middle.length + 2 },
        ],
    });
    const parsedCitation = cdaFactEvidenceSchema.parse(JSON.parse(JSON.stringify(citation)));
    const references = linkCdaPagePassages(cda, map);
    assert.equal(cdaFactIsSupported({ ...fact, cdaEvidence: parsedCitation }, cda, text, units, references), true);
    assert.equal(cdaFactIsSupported({ ...fact, cdaEvidence: undefined }, cda, text, units, references), false);
    const { additionalSteps, ...firstOnly } = parsedCitation;
    assert.ok(additionalSteps);
    const [extra, last] = additionalSteps;
    const accepted = { ...fact, decision: 'accepted' } as const;
    for (const incomplete of [
        firstOnly,
        { ...firstOnly, additionalSteps: [extra] },
        { ...firstOnly, additionalSteps: [last, extra] },
        { ...firstOnly, additionalSteps: [{ ...extra, stepId: 'stale-step' }, last] },
        { ...firstOnly, additionalSteps: [{ ...extra, narrativeStart: extra.narrativeStart + 1 }, last] },
        ...(['x', 'y', 'width', 'height'] as const).map((axis) => ({
            ...firstOnly, additionalSteps: [extra, { ...last, bounds: { ...last.bounds, [axis]: last.bounds[axis] / 2 } }],
        })),
    ]) {
        assert.equal(cdaFactIsSupported({ ...accepted, cdaEvidence: incomplete }, cda, text, units, references), false);
    }
    const changed = { ...cda, attachmentSha256: 'f'.repeat(64) };
    assert.equal(cdaFactIsSupported(accepted, changed, text, units, linkCdaPagePassages(changed, map)), false);
    const mixedSources = { ...map, pages: [{ ...map.pages[0], steps: [
        first, { ...second, id: `${second.id}:ocr:${'f'.repeat(64)}` }, third,
    ] }] };
    assert.equal(linkCdaPagePassages(cda, mixedSources).size, 0);
});

test('cites separate runs on the same line when the PDF shows a word gap that the Markdown omits', async () => {
    const pdf = await PDFDocument.create({ updateMetadata: false });
    const page = pdf.addPage();
    const plain = await pdf.embedFont(StandardFonts.Helvetica);
    const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
    page.drawText(opening, { x: 30, y: 760, size: 12, font: plain });
    page.drawText(middle, { x: 30 + plain.widthOfTextAtSize(`${opening} `, 12), y: 760, size: 12, font: bold });
    page.drawText(ending, { x: 30, y: 736, size: 12, font: plain });
    await pdf.attach(new TextEncoder().encode(CDA_XML), 'parte.bin');
    const { cda, map, text, units } = await extract(await pdf.save());
    assert.ok(text.includes(`${opening}${middle}`));
    const [fact] = cdaDossierFacts(cda, map, text, units, []);
    assert.equal(fact?.decision, 'pending');
    const cited = [fact.cdaEvidence?.stepId, ...(fact.cdaEvidence?.additionalSteps ?? []).map((step) => step.stepId)];
    assert.deepEqual(cited, map.pages[0].steps.map((step) => step.id));
    assert.equal(cdaFactIsSupported(fact, cda, text, units, linkCdaPagePassages(cda, map)), true);

    const prefix = 'Passo sintetico. Valore XQ-';
    const otherPage = pdf.addPage();
    otherPage.drawText(prefix, { x: 30, y: 760, size: 12, font: plain });
    otherPage.drawText('17.', { x: 30 + plain.widthOfTextAtSize(prefix, 12), y: 760, size: 12, font: bold });
    otherPage.drawText(ending, { x: 30, y: 736, size: 12, font: plain });
    const repeated = await extract(await pdf.save());
    assert.equal(repeated.map.pages[1].steps.length, 3);
    assert.equal(linkCdaPagePassages(repeated.cda, repeated.map).size, 0);
    assert.deepEqual(cdaDossierFacts(repeated.cda, repeated.map, repeated.text, repeated.units, []), []);
});

test('requires every authored entry field and rejects an ungrounded title on retained text facts', async () => {
    const { cda, map, text, units } = await extract(await syntheticCdaPdf([CDA_XML], [CDA_NARRATIVE]));
    const [emitted] = cdaDossierFacts(cda, map, text, units, []);
    const fact: DossierFact = { ...emitted, decision: 'accepted' };
    const references = linkCdaPagePassages(cda, map);
    const section = cda.sections[0];
    assert.deepEqual(fact.values, { title: section.title, text: CDA_NARRATIVE, date: '2025-01-10' });
    assert.equal(cdaFactIsSupported(fact, cda, text, units, references), true);
    for (const [field, replacement] of Object.entries({
        title: 'Titolo inventato', date: '2025-01-11', subject: 'familiare', temporality: 'storica',
        certainty: 'ipotetica', preparedNotes: 'Nota inventata', textSource: 'prepared', text: opening,
    })) {
        assert.equal(cdaFactIsSupported({ ...fact, values: { ...fact.values, [field]: replacement } }, cda, text, units, references),
            false, field);
    }
    const candidate: DossierFact = { ...fact, cdaEvidence: undefined, factId: 'text-candidate', origin: 'parser:section', kind: 'assessment' };
    for (const title of [section.title, 'Passo sintetico.']) {
        const [backed] = cdaDossierFacts(cda, map, text, units, [{ ...candidate, values: { ...candidate.values, title } }]);
        assert.equal(backed.factId, candidate.factId);
        assert.equal(cdaFactIsSupported(backed, cda, text, units, references), true);
    }
    const unknownTitle = { ...candidate, values: { ...candidate.values, title: 'Titolo inventato' } };
    const [fallback] = cdaDossierFacts(cda, map, text, units, [unknownTitle]);
    assert.equal(fallback.origin, 'parser:cda');
    assert.equal(fallback.values.title, section.title);
    assert.equal(cdaFactIsSupported({ ...unknownTitle, cdaEvidence: fact.cdaEvidence }, cda, text, units, references), false);

    const undatedXml = CDA_XML.replace(' Data referto: 10/01/2025.', '');
    const undated = await extract(await syntheticCdaPdf([undatedXml], [`${opening} ${middle}`]));
    const [undatedFact] = cdaDossierFacts(undated.cda, undated.map, undated.text, undated.units, []);
    assert.equal(undatedFact.values.date, '');
    assert.equal(undatedFact.decision, 'pending');
});

test('withholds CDA facts for a second occurrence with different segmentation, changed text or separated layout', async () => {
    const line = (text: string, y: number, x = 30) => ({ text, x, y });
    const wrapped = [line(opening, 760), line(middle, 736), line(ending, 712)];
    const signedXml = CDA_XML.replace('Valore XQ-17.', 'Valore +17.');
    const examples = [
        { reason: 'repeat on another page inside a longer step', pages: [wrapped, [line(`Ripetizione: ${CDA_NARRATIVE} Fine.`, 760)]] },
        { reason: 'repeat on the same page in two different steps', pages: [[...wrapped, line(`${opening} ${middle}`, 650), line(ending, 626)]] },
        { reason: 'value differs', pages: [[wrapped[0], line('Valore XQ-18.', 736), wrapped[2]]] },
        { reason: 'sign differs', pages: [[wrapped[0], line('Valore -17.', 736), wrapped[2]]], xml: signedXml },
        { reason: 'digits separated by a line break', pages: [[wrapped[0], line('Valore +1', 736), line('7.', 712), line(ending, 688)]], xml: signedXml },
        { reason: 'content moves to a new page', pages: [wrapped.slice(0, 1), wrapped.slice(1)] },
        { reason: 'columns separated by a gutter', pages: [[wrapped[0], line(`${middle} ${ending}`, 760, 340)]] },
        { reason: 'next line starts under a different column', pages: [[wrapped[0], line(`${middle} ${ending}`, 736, 340)]] },
    ];
    for (const { reason, pages, xml } of examples) {
        const { cda, map, text, units } = await extract(await placedCdaPdf(pages, xml));
        assert.equal(linkCdaPagePassages(cda, map).size, 0, reason);
        assert.deepEqual(cdaDossierFacts(cda, map, text, units, []), [], reason);
    }
});

test('keeps the single-step citation format and checks map and CDA completeness and work limits', async () => {
    const { cda, map, text, units } = await extract(await syntheticCdaPdf([CDA_XML], [CDA_NARRATIVE]));
    const [page] = map.pages;
    const [step] = page.steps;
    const [fact] = cdaDossierFacts(cda, map, text, units, []);
    const sectionId = cdaPassageId(cda, cda.sections[0]);
    assert.deepEqual(fact.cdaEvidence, { sectionId, page: 1, stepId: step.id, bounds: step.bounds });
    assert.equal(cdaFactIsSupported(fact, cda, text, units, linkCdaPagePassages(cda, map)), true);
    const partialCda = {
        ...cda, coverage: 'partial' as const,
        sections: [cda.sections[0], { ...cda.sections[1], codesOmitted: true as const }],
    };
    assert.deepEqual(cdaDossierFacts(partialCda, map, text, units, []), []);
    const invalidMaps: CdaPdfSteps[] = [
        { ...map, coverage: 'partial' },
        { ...map, schemaVersion: 2 },
        { ...map, sourceSha256: 'f'.repeat(64) },
        { ...map, pages: [{ ...page, coverage: 'partial' }] },
        { ...map, pages: [page, { page: 2, status: 'unreadable', steps: [] }] },
        { ...map, pages: [page, { page: 2, status: 'located', steps: [{ ...step, id: 'outside', text: 'a'.repeat(DOSSIER_MAP_MAX_CONTENT_BYTES) }] }] },
        { ...map, pages: [{ ...page, steps: [step, ...Array.from({ length: DOSSIER_MAP_MAX_STEPS }, (_, n) =>
            ({ ...step, id: `extra-${n}`, text: 'a' }))] }] },
        { ...map, pages: [page, ...Array.from({ length: DOSSIER_MAP_MAX_PAGES }, (_, n) =>
            ({ ...page, page: n + 2, steps: [{ ...step, id: `extra-${n}`, text: 'a' }] }))] },
    ];
    for (const incomplete of invalidMaps) {
        assert.equal(linkCdaPagePassages(cda, incomplete).size, 0);
        assert.equal(cdaFactIsSupported(fact, cda, text, units, linkCdaPagePassages(cda, incomplete)), false);
    }

    for (const count of [32, 33]) {
        const steps = Array.from({ length: count }, (_, n) => ({
            id: `passo-${n + 1}`, text: `Passo ${n + 1}.`, bounds: { x: 0.1, y: 0.03 + n * 0.025, width: 0.1, height: 0.02 },
        }));
        const section = { ...cda.sections[0], narrative: steps.map((step) => step.text).join(' '), codes: [] };
        const reference = linkCdaPagePassages({ ...cda, sections: [section] }, { ...map, pages: [{ ...page, steps }] })
            .get(cdaPassageId(cda, section));
        if (count === 32) assert.equal(reference?.additionalSteps?.length, 31);
        else assert.equal(reference, undefined);
    }
});
