import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { CDA_CF, CDA_SIGNED_FIRST_VERSION, CDA_XML, syntheticCdaPdf } from './domain/documents/fixtures/pdf-cda-fixture';
import { syntheticTaxCode } from './patient-identity.test-support.ts';
import type { DossierAcquisitionDecision } from './domain/documents/dossier-acquisition';

const { decideVerifiedDossierSource } = await import('./dossier-acquisition-decision');
const { extractDossierSourceBytes } = await import('./domain/documents/dossier-extraction-host');

const narrative = 'Conclusione sintetica da conservare.';
const internal = 'Passo interno sintetico.';
const created = '<effectiveTime value="20240229"/>';
const patientId = randomUUID();
const chart = [{ id: patientId, taxCode: CDA_CF, firstName: 'Qax', lastName: 'Sintetica' }];
const page = ['Sezione principale', narrative, 'Data del referto: 29/02/2024', 'Sezione interna', internal];

type Case = { header?: string; lines?: readonly string[]; body?: string; subject?: string; patients?: typeof chart };

async function decide({ header = `${CDA_SIGNED_FIRST_VERSION}${created}`, lines = page, body = narrative, subject = CDA_CF, patients = chart }: Case = {}) {
    const xml = CDA_XML.replace('  <title>', `  ${header}<title>`)
        .replace('Passo <content>sintetico</content>. Valore XQ-17. Data referto: 10/01/2025.', body)
        .replace('Passo interno &amp; prova.', internal)
        .replaceAll(CDA_CF, subject);
    const bytes = await syntheticCdaPdf([xml], lines);
    const extraction = await extractDossierSourceBytes(bytes);
    return decideVerifiedDossierSource({ extraction, sha256: createHash('sha256').update(bytes).digest('hex'), fileName: 'relazione.pdf', patients, patientId });
}

function outcome(decision: DossierAcquisitionDecision, itemId = 'section-1') {
    const candidate = decision.candidates.find(item => item.itemId === itemId);
    if (candidate) return { status: 'acquired', date: candidate.date, role: candidate.source.dateRole };
    const item = decision.items.find(entry => entry.itemId === itemId) ?? decision.items.find(entry => entry.itemId === 'document');
    return { status: item?.status, reason: item?.reason };
}

const signer = (code: string) => `<legalAuthenticator><time value="20240229"/><signatureCode code="${code}"/>
  <assignedEntity><id root="2.25.7002" extension="FIRMA-1"/></assignedEntity></legalAuthenticator>`;
const version = (number: number, id = 'DOC-1', set = 'DOC-1') =>
    `<id root="2.25.7001" extension="${id}"/><setId root="2.25.7001" extension="${set}"/><versionNumber value="${number}"/>`;

test('a legally signed first version is definitive and its creation day supports the entry', async () => {
    const decision = await decide();
    assert.deepEqual(outcome(decision), { status: 'acquired', date: '2024-02-29', role: 'document_creation' });
    assert.deepEqual(outcome(decision, 'section-2'), { status: 'acquired', date: '2024-02-29', role: 'document_creation' });
    const [first] = decision.candidates;
    assert.equal(first.source.xml?.datePath, '/ClinicalDocument[1]/effectiveTime[1]/@value');
    assert.deepEqual(first.source.passages.map(passage => passage.field), ['title', 'text', 'date']);
});

test('without a legal signature, with a status other than completed or an incoherent first version the entry stays in review', async () => {
    assert.equal(outcome(await decide()).status, 'acquired');
    for (const header of [
        `${version(1)}${created}`,
        `${version(1)}${signer('X')}${created}`,
        `${version(1)}${signer('I')}${created}`,
        `<statusCode code="completed"/>${version(1)}${created}`,
        `${version(1, 'DOC-1', 'DOC-0')}${signer('S')}${created}`,
        `<id root="2.25.7001" extension="DOC-1"/><versionNumber value="1"/>${signer('S')}${created}`,
        `<id root="2.25.7001" extension="DOC-1"/><setId root="2.25.7001" extension="DOC-1"/>${signer('S')}${created}`,
        `${version(1)}${signer('S')}${signer('S')}${created}`,
    ]) {
        const decision = await decide({ header });
        assert.equal(decision.candidates.length, 0, header);
        assert.deepEqual(outcome(decision), { status: 'review', reason: 'not_definitive' }, header);
    }
    const draft = await decide({ header: `<sdtc:statusCode xmlns:sdtc="urn:hl7-org:sdtc" code="active"/>${CDA_SIGNED_FIRST_VERSION}${created}` });
    assert.deepEqual(draft, { candidates: [], items: [{ itemId: 'document', status: 'review', reason: 'not_definitive' }] });
});

test('a document that replaces or appends to an earlier one stays in review with its own reason', async () => {
    assert.equal(outcome(await decide()).status, 'acquired');
    const parent = '<parentDocument><id root="2.25.7001" extension="DOC-1"/><setId root="2.25.7001" extension="DOC-1"/><versionNumber value="1"/></parentDocument>';
    for (const header of [
        `${version(2, 'DOC-2')}${signer('S')}<relatedDocument typeCode="RPLC">${parent}</relatedDocument>${created}`,
        `${version(2, 'DOC-2')}${signer('S')}${created}`,
        `${version(1)}${signer('S')}<relatedDocument typeCode="APND">${parent}</relatedDocument>${created}`,
    ]) {
        const decision = await decide({ header });
        assert.equal(decision.candidates.length, 0, header);
        assert.deepEqual(outcome(decision), { status: 'review', reason: 'document_revision' }, header);
    }
});

test('birth, sampling, signature, print or import dates and two plausible dates never become the entry date', async () => {
    assert.deepEqual(outcome(await decide()), { status: 'acquired', date: '2024-02-29', role: 'document_creation' });
    const withPage = (label: string) => ['Sezione principale', narrative, label, 'Sezione interna', internal];
    const cases: Case[] = [
        { lines: withPage('Data di nascita: 29/02/2024') },
        { lines: withPage('Data prelievo: 29/02/2024') },
        { lines: withPage('Data firma: 29/02/2024') },
        { lines: withPage('Data di stampa: 29/02/2024') },
        { lines: withPage('Stampato il 29/02/2024') },
        { header: CDA_SIGNED_FIRST_VERSION },
        { header: `${CDA_SIGNED_FIRST_VERSION}<effectiveTime nullFlavor="UNK"/>` },
        { lines: [...page, 'Data del documento: 01/03/2024'] },
        { lines: [...page, 'Data del referto: 29/02/2024'] },
        { body: `${narrative} Esame del 01/03/2024 e controllo del 02/03/2024.`,
            lines: ['Sezione principale', `${narrative} Esame del 01/03/2024 e controllo del 02/03/2024.`, 'Data del referto: 29/02/2024', 'Sezione interna', internal] },
    ];
    for (const item of cases) {
        const decision = await decide(item);
        assert.equal(decision.candidates.some(candidate => candidate.itemId === 'section-1'), false, JSON.stringify(item));
        assert.deepEqual(outcome(decision), { status: 'review', reason: 'date_unverified' }, JSON.stringify(item));
    }
});

test('another subject, an unverifiable identity or two charts with the same code never produce an automatic entry', async () => {
    assert.equal(outcome(await decide()).status, 'acquired');
    const other = syntheticTaxCode(903);
    const cases: Array<[Case, string]> = [
        [{ patients: [{ ...chart[0], taxCode: other }] }, 'identity_mismatch'],
        [{ subject: other }, 'identity_mismatch'],
        [{ patients: [...chart, { ...chart[0], id: randomUUID() }] }, 'identity_duplicate'],
        [{ subject: demoIdentifier(159) }, 'identity_unverified'],
    ];
    for (const [item, reason] of cases) {
        const decision = await decide(item);
        assert.deepEqual(decision.candidates, [], reason);
        assert.ok(decision.items.length > 0 && decision.items.every(entry => entry.status === 'review'), reason);
        assert.ok(decision.items.some(entry => entry.reason === reason), `${reason}: ${JSON.stringify(decision.items.map(entry => entry.reason))}`);
    }
});
