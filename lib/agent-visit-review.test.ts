import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { agentCassetteFixture } from './test-fixtures/agent-cassette';
import { withdrawConsent } from './test-fixtures/agent-consent';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { db, type Patient } from './db';
import { clearVisitItems, agentItemDiscardAdmitted, agentItemListUnreadable, agentVisitAwaitsReview, inspectAgentVisit, prepareAgentApplication, prepareAgentItemDecision,
    AGENT_ITEM_IN_RECORD, ALLERGY_DETAILS_DIFFER, CHECKUP_SOURCE_UNVERIFIED, DESKTOP_PROPOSAL_UNREADABLE, MODEL_HYPOTHESIS_NEEDS_DECISION, OBSERVATION_NEEDS_DECISION, desktopProposalOrigin } from './agent-visit-review';
import { AGENT_OPERATIONS, type AgentMandateInput } from './agent-mandate-contract';
import type { AgentItemKind } from './agent-cassette-crypto';
import { AGENT_ITEM_OPERATION } from './agent-cassette-contract';
import { readPatientDiaryMetadata } from './patient-diary-metadata';
import { agentVisitPdfText } from './agent-visit-pdf-text';
import { LOCKED_DATA_PLACEHOLDER } from './locked-field-guard';
import { UNREADABLE_LIST } from './encrypted-list';

const pdfText = (text: string) => async () => ({ text, beyondText: false });

const cfA = demoIdentifier(7), cfB = demoIdentifier(11);
function patient(cf: string): Patient { return { id: 'synthetic-' + cf, taxCode: cf, firstName: 'Persona', lastName: 'Sintetica',
    address: '', phone: '', updatedAt: new Date(), createdAt: new Date(), version: 1 }; }
async function fixture(cf = cfA, wrongHash = false, proposal?: { kind: 'service' | 'observation' | 'therapy' | 'diagnosis' | 'exemption' | 'allergy'; values: Record<string, string>; quote: string },
    provider: AgentMandateInput['provider'] = 'local', allowsClinicalEgress = provider !== 'local') {
    const f = await agentCassetteFixture(proposal?.kind === 'allergy' ? [...AGENT_OPERATIONS, 'visita.proponi.allergia'] : undefined, provider);
    if (!allowsClinicalEgress) withdrawConsent(f.database, f.mandate.id);
    db.setKey(f.masterKey);
    const visitId = randomUUID();
    const seal = (id: string, kind: AgentItemKind, value: unknown) => {
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        return { bytes, envelope: sealAgentItemNode(f.mandate.publicKey, { mandateRef: f.mandate.id, visitId, itemId: id, kind }, bytes) };
    };
    const anchor = seal(visitId, 'anchor', { fiscalCode: cf });
    let receipt = f.run(() => f.store.open(f.principal, visitId, anchor.envelope));
    const bytes = Buffer.from('%PDF-1.4\nSYNTHETIC_PDF_IDENTITY\n%%EOF');
    const id = randomUUID(), payload = seal(id, 'pdf', { name: 'synthetic.pdf', base64: bytes.toString('base64') });
    const item = { id, kind: 'pdf' as const, envelope: payload.envelope, byteLength: payload.bytes.length,
        documentHash: wrongHash ? 'a'.repeat(64) : createHash('sha256').update(bytes).digest('hex') };
    receipt = f.run(() => f.store.add(f.principal, visitId, receipt.revision, item));
    assert.equal(AGENT_ITEM_OPERATION[item.kind], 'visita.allega');
    if (proposal) {
        const proposalId = randomUUID(), value = seal(proposalId, proposal.kind, { values: proposal.values, quote: proposal.quote,
            source: { sha256: item.documentHash, fileName: 'synthetic.pdf' } });
        receipt = f.run(() => f.store.add(f.principal, visitId, receipt.revision, { id: proposalId, kind: proposal.kind,
            envelope: value.envelope, byteLength: value.bytes.length, documentHash: null }));
    }
    f.run(() => f.store.close(f.principal, visitId, receipt.revision));
    const [row] = f.rows();
    assert.ok(row);
    return { row: { ...row, appliedItemIds: [] }, close() { db.setKey(null); f.database.close(); } };
}

test('una visita già decisa in parte non propone una nuova scheda', async () => {
    const f = await fixture();
    try {
        const inspect = (appliedItemIds: string[]) => inspectAgentVisit({ ...f.row, appliedItemIds }, [], null, new AbortController().signal, pdfText('Paziente CF ' + cfA), 'ambulatorio-sintetico');
        const first = await inspect([]), partial = await inspect([randomUUID()]);
        assert.equal(first.newPatient?.proposed.taxCode, cfA);
        assert.deepEqual(first.blockers, []);
        assert.equal(partial.newPatient, null);
        assert.deepEqual(partial.blockers, ['Per completare una visita già decisa in parte, serve la scheda del paziente.']);
    } finally { f.close(); }
});

test('a PDF with another patient tax code blocks the whole cassette and produces no automatic application', async () => {
    const f = await fixture();
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit(f.row, [patient(cfA), patient(cfB)], null, signal, pdfText('Paziente CF ' + cfB));
        assert.ok(review.blockers.length);
        assert.match(review.blockers.join(' '), new RegExp(cfB));
        assert.equal(await prepareAgentApplication(review, signal), null);
    } finally { f.close(); }
});

test('a prescription bearing patient and physician tax codes matches only the existing patient', async () => {
    const f = await fixture();
    try {
        const review = await inspectAgentVisit(f.row, [patient(cfA), patient(cfB)], cfB, new AbortController().signal,
            pdfText(`Paziente CF ${cfA}\nMedico prescrittore\nCodice fiscale del medico: ${cfB}`));
        assert.deepEqual(review.blockers, []);
        assert.equal(review.patient?.taxCode, cfA);
    } finally { f.close(); }
});

test('two visits deposited at the same time are linked by their PDF tax codes, never by time', async () => {
    for (const cf of [cfA, cfB]) {
        const f = await fixture(cf);
        try {
            f.row.depositedAt = 1900000000000;
            const review = await inspectAgentVisit(f.row, [patient(cfA), patient(cfB)], null, new AbortController().signal, pdfText('Paziente CF ' + cf));
            assert.deepEqual(review.blockers, []);
            assert.equal(review.patient?.taxCode, cf);
        } finally { f.close(); }
    }
});

test('missing, unregistered or duplicated patient identity prevents automatic application', async () => {
    const f = await fixture();
    try {
        for (const [patients, pdf] of [[[], 'Paziente CF ' + cfA], [[patient(cfA), { ...patient(cfA), id: 'synthetic-duplicate' }], 'Paziente CF ' + cfA],
            [[patient(cfA)], 'Documento sintetico senza identità']] as const) {
            const review = await inspectAgentVisit(f.row, [...patients], null, new AbortController().signal, pdfText(pdf));
            assert.ok(review.blockers.length);
        }
    } finally { f.close(); }
});

test('a changed PDF hash never reaches the browser parser', async () => {
    const f = await fixture(cfA, true);
    try {
        let parsed = false;
        const review = await inspectAgentVisit(f.row, [patient(cfA)], null, new AbortController().signal, async () => { parsed = true; return { text: 'Paziente CF ' + cfA, beyondText: false }; });
        assert.equal(parsed, false);
        assert.ok(review.blockers.length);
    } finally { f.close(); }
});

test('locking during local PDF inspection discards the result', async () => {
    const f = await fixture();
    try {
        const controller = new AbortController();
        await assert.rejects(inspectAgentVisit(f.row, [patient(cfA)], null, controller.signal, async () => { controller.abort(); return { text: 'Paziente CF ' + cfA, beyondText: false }; }));
    } finally { f.close(); }
});

test('an already cancelled cassette PDF removes the preview listener', async ({ mock: mocks }) => {
    mocks.timers.enable({ apis: ['setTimeout'] });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(agentVisitPdfText(new Uint8Array([1]), controller.signal));
    assert.deepEqual(getEventListeners(controller.signal, 'abort'), []);
});

for (const [prefix, suffix, blocked] of [
    ['Non assume ', '', true], ['La madre assume ', '', true], ['', ', sospeso.', true], ['Visita odierna. ', '', false],
] as const) {
    test(`a therapy quote keeps the qualifiers from the source (${(prefix || suffix).trim()})`, async () => {
        const quote = 'Farmaco Sintetico 1 compressa al giorno dal 2026-11-17';
        const f = await fixture(cfA, false, { kind: 'therapy', quote, values: {
            drugName: 'Farmaco Sintetico', dosage: '1 compressa al giorno', status: 'active', startDate: '2026-11-17',
        } });
        const query = mock.method(db.therapies, 'query', () => ({ toArray: async () => [] }));
        try {
            const review = await inspectAgentVisit(f.row, [patient(cfA)], null, new AbortController().signal,
                pdfText('Paziente CF ' + cfA + '\n' + prefix + quote + suffix));
            assert.deepEqual(review.blockers, []);
            assert.equal(review.proposalBlockers.length > 0, blocked);
        } finally { query.mock.restore(); f.close(); }
    });
}


for (const [provider, allowsClinicalEgress] of [['openai', false], ['anthropic', false], ['openai', true], ['local', false]] as const) {
    test(`L2: the ${provider} cassette with egress ${allowsClinicalEgress} brings its PDF to the doctor`, async () => {
        const f = await fixture(cfA, false, undefined, provider, allowsClinicalEgress);
        assert.equal(Boolean(f.row.allowsClinicalEgress), allowsClinicalEgress);
        const get = mock.method(db.patients, 'get', async () => patient(cfA));
        try {
            const signal = new AbortController().signal;
            const review = await inspectAgentVisit(f.row, [patient(cfA)], null, signal, pdfText('Paziente CF ' + cfA));
            assert.deepEqual([...review.blockers, ...review.proposalBlockers], []);
            const reviewed = await prepareAgentApplication(review, signal);
            assert.equal(reviewed?.phase, 'review');
            assert.deepEqual(reviewed?.items.map(item => item.kind), ['pdf']);
            assert.equal(agentVisitAwaitsReview(review), true);
            assert.equal(agentVisitAwaitsReview({ ...review, appliedItemIds: review.visit.items.map(item => item.id) }), false);
        } finally { get.mock.restore(); f.close(); }
    });
}

test('un esame resta fuori dal gruppo, anche se segnato prima di creare la scheda, e si decide da solo', async () => {
    const quote = 'LOINC 2345-7. Glucosio 100 mg/dL intervallo 70 110';
    const f = await fixture(cfA, false, { kind: 'observation', values: { code: '2345-7', display: 'Glucosio', value: '100', unitCode: 'mg/dL', unit: 'mg/dL', observedAt: '2026-11-17', refLow: '70', refHigh: '110', refText: '70 110' }, quote });
    const query = mock.method(db.observations, 'query', () => ({ toArray: async () => [] }));
    const get = mock.method(db.patients, 'get', async () => patient(cfA));
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit(f.row, [patient(cfA)], null, signal, pdfText('Paziente CF ' + cfA + '\n' + quote));
        assert.deepEqual([...review.blockers, ...review.proposalBlockers], [OBSERVATION_NEEDS_DECISION]);
        const [pdf, exam] = review.visit.items.map(item => item.id);
        assert.ok(pdf && exam);
        assert.equal(agentVisitAwaitsReview(review), false);
        assert.equal(await prepareAgentApplication(review, signal), null);
        const alone = { ...review, appliedItemIds: [pdf] };
        assert.equal(clearVisitItems(alone).block, OBSERVATION_NEEDS_DECISION);
        assert.equal(await prepareAgentApplication(alone, signal, undefined, {}, {}, true), null);
        const first = await inspectAgentVisit(f.row, [], null, signal, pdfText('Paziente CF ' + cfA + '\n' + quote), 'ambulatorio-sintetico');
        const identity = { taxCode: cfA, firstName: 'Persona', lastName: 'Sintetica' };
        for (const [shown, person] of [[review, undefined], [first, identity]] as const)
            for (const drafts of [{}, { [exam]: { decision: 'keep' } }, { [exam]: { decision: 'correct', correction: { value: '110' } } }] as const) {
                const input = await prepareAgentApplication(shown, signal, person, drafts, {}, true);
                assert.deepEqual([input?.items.map(item => item.id), input?.deferredItemIds, input?.decisions], [[pdf], [exam], undefined]);
            }
        const discarded = await prepareAgentApplication(first, signal, identity, { [exam]: { decision: 'discard' } });
        assert.deepEqual([discarded?.items.map(item => item.id), discarded?.decisions], [[pdf], [{ itemId: exam, decision: 'discard' }]]);
        for (const decision of ['keep', 'correct'] as const) assert.equal((await prepareAgentItemDecision(alone, exam, decision, signal, { value: '110' }))?.decision, decision);
    } finally { get.mock.restore(); query.mock.restore(); f.close(); }
});

for (const [kind, field, values, quote] of [
    ['diagnosis', 'diagnoses', { description: 'Diagnosi sintetica', code: 'E11.9', system: 'ICD-10', date: '2026-11-17' }, 'Diagnosi sintetica E11.9 ICD-10 2026-11-17'],
    ['exemption', 'exemptions', { code: '013' }, 'Esenzione 013'],
    ['allergy', 'allergies', { substance: 'Nichel', reaction: 'orticaria' }, 'Riferisce allergia a Nichel con orticaria'],
] as const) test(`a ${field} list this session cannot read keeps the visit readable and blocks only what touches it`, async () => {
    const f = await fixture(cfA, false, { kind, values, quote });
    const unreadable = { ...patient(cfA), [field]: LOCKED_DATA_PLACEHOLDER } as unknown as Patient;
    const get = mock.method(db.patients, 'get', async () => unreadable);
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit(f.row, [unreadable], null, signal, pdfText('Paziente CF ' + cfA + '\n' + quote));
        const item = review.visit.items.find(candidate => candidate.kind === kind)!;
        assert.ok(review.itemBlockers.get(item.id)?.includes(UNREADABLE_LIST[field]));
        assert.ok(review.proposalBlockers.includes(UNREADABLE_LIST[field]));
        assert.equal(review.currentSummary.get(item.id), 'Dato protetto');
        assert.equal(await prepareAgentApplication(review, signal), null);
        for (const decided of [{ appliedItemIds: [item.id] }, { discardedItemIds: [item.id] }]) {
            const settled = await inspectAgentVisit({ ...f.row, ...decided }, [unreadable], null, signal, pdfText('Paziente CF ' + cfA + '\n' + quote));
            assert.deepEqual([settled.itemBlockers.size, settled.proposalBlockers], [0, []]);
        }
    } finally { get.mock.restore(); f.close(); }
});

for (const [kind, field, values, quote, correction] of [
    ['diagnosis', 'diagnoses', { description: 'Diagnosi sintetica', code: 'E11.9', system: 'ICD-10', date: '2026-11-17' }, 'Diagnosi sintetica E11.9 ICD-10 2026-11-17', { description: 'Diagnosi corretta dal medico' }],
    ['exemption', 'exemptions', { code: '013' }, 'Esenzione 013', { code: '013' }],
    ['allergy', 'allergies', { substance: 'Nichel', reaction: 'orticaria' }, 'Riferisce allergia a Nichel con orticaria', { reaction: 'orticaria' }],
] as const) test(`no decision on a ${kind} proposal composes the unreadable ${field} list into a write`, async () => {
    const f = await fixture(cfA, false, { kind, values, quote });
    const unreadable = { ...patient(cfA), [field]: LOCKED_DATA_PLACEHOLDER } as unknown as Patient;
    const get = mock.method(db.patients, 'get', async () => unreadable);
    const seal = mock.method(db, 'sealLocalDraft');
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit(f.row, [unreadable], null, signal, pdfText('Paziente CF ' + cfA + '\n' + quote));
        const item = review.visit.items.find(candidate => candidate.kind === kind)!;
        assert.equal(agentItemListUnreadable(review, item), true);
        assert.equal(await prepareAgentItemDecision(review, item.id, 'correct', signal, correction), null);
        assert.equal(await prepareAgentItemDecision(review, item.id, 'keep', signal), null);
        assert.equal(await prepareAgentApplication(review, signal, undefined, { [item.id]: { decision: 'correct', correction } }), null);
        const readable = await inspectAgentVisit(f.row, [patient(cfA)], null, signal, pdfText('Paziente CF ' + cfA + '\n' + quote));
        const sameItem = readable.visit.items.find(candidate => candidate.kind === kind)!;
        assert.equal(agentItemListUnreadable(readable, sameItem), false);
        await assert.rejects(prepareAgentItemDecision(readable, sameItem.id, kind === 'diagnosis' ? 'correct' : 'keep', signal, correction), new RegExp(UNREADABLE_LIST[field].slice(0, 30)));
        assert.equal(seal.mock.calls.filter(call => Array.isArray(call.arguments[0])).length, 0);
    } finally { seal.mock.restore(); get.mock.restore(); f.close(); }
});

for (const [name, quote, correction, expected] of [
    ['il codice scelto conserva la provenienza', 'La figlia riferisce Asma bronchiale nota', { code: 'CA23', system: 'ICD-11' }, { status: 'reported', by: 'caregiver', evidence: true }],
    ['il testo cambiato perde la provenienza', 'La figlia riferisce Asma bronchiale nota', { description: 'Asma allergica' }, undefined],
    ['il testo cambiato conserva solo la scelta del medico', 'La figlia riferisce Asma bronchiale nota', { description: 'Asma allergica', attestation: 'to_verify' }, { status: 'to_verify' }],
    ['il sospetto aspetta una scelta', 'Sospetta Asma bronchiale', {}, null],
    ['il sospetto non diventa un riscontro', 'Sospetta Asma bronchiale', { attestation: 'documented' }, null],
    ['il sospetto resta da accertare', 'Sospetta Asma bronchiale', { attestation: 'to_verify' }, { status: 'to_verify', evidence: true }],
    ['il medico scioglie il sospetto', 'Sospetta Asma bronchiale', { attestation: 'reported' }, { status: 'reported', by: 'clinician' }],
    ['la negazione certa non si registra', 'Nega Asma bronchiale', {}, null],
    ['la negazione incerta si corregge', 'Asma bronchiale, non dispnea', {}, undefined],
] as const) test(name, async () => {
    const f = await fixture(cfA, false, { kind: 'diagnosis', values: { description: 'Asma bronchiale' }, quote });
    const get = mock.method(db.patients, 'get', async () => patient(cfA));
    const seal = mock.method(db, 'sealLocalDraft');
    try {
        const signal = new AbortController().signal;
        const inspected = await inspectAgentVisit(f.row, [patient(cfA)], null, signal, pdfText(`Paziente CF ${cfA}\nData visita: 17/11/2026\n${quote}`));
        const [pdf, item] = inspected.visit.items;
        const review = { ...inspected, appliedItemIds: [pdf!.id] };
        const decision = await prepareAgentItemDecision(review, item!.id, 'correct', signal, correction);
        if (expected === null) return assert.equal(decision, null);
        assert.ok(decision);
        const written = seal.mock.calls.map(call => call.arguments[0]).find(Array.isArray)?.[0];
        const { evidence, ...label } = expected && 'evidence' in expected ? expected : { ...expected, evidence: false };
        assert.deepEqual(written.attestation, expected && { ...label, ...(evidence && { evidence: { attachmentId: pdf!.id, quote } }) });
    } finally { seal.mock.restore(); get.mock.restore(); f.close(); }
});

for (const [name, stored, proposed, outcome] of [
    ['allergia nuova', [], { reaction: 'orticaria' }, 'new'],
    ['allergia senza dettagli già presente', [{ reaction: 'orticaria' }], {}, 'same'],
    ['stessa reazione', [{ reaction: 'Orticaria' }], { reaction: 'orticaria' }, 'same'],
    ['reazione nuova', [{}], { reaction: 'orticaria' }, 'blocked'],
    ['reazione diversa', [{ reaction: 'nausea' }], { reaction: 'orticaria' }, 'blocked'],
    ['gravità nuova', [{ reaction: 'orticaria' }], { reaction: 'orticaria', severity: 'severe' }, 'blocked'],
    ['una riga su due coincide', [{ reaction: 'nausea' }, { reaction: 'orticaria' }], { reaction: 'orticaria' }, 'same'],
] as const) test('Allergia in scheda: ' + name, async () => {
    const quote = 'Riferisce allergia a Nichel con orticaria, grave';
    const f = await fixture(cfA, false, { kind: 'allergy', values: { substance: 'Nichel', ...proposed }, quote });
    const chart = { ...patient(cfA), allergies: stored.map(row => ({ substance: 'nichel', ...row })) };
    const get = mock.method(db.patients, 'get', async () => chart);
    const seal = mock.method(db, 'sealLocalDraft');
    try {
        const signal = new AbortController().signal;
        const inspected = await inspectAgentVisit(f.row, [chart], null, signal, pdfText(`Paziente CF ${cfA}\nData visita: 17/11/2026\n${quote}`));
        const [pdf, item] = inspected.visit.items;
        assert.equal(inspected.inRecordItemIds.includes(item!.id), outcome === 'same');
        assert.deepEqual(inspected.itemBlockers.get(item!.id), outcome === 'blocked' ? [ALLERGY_DETAILS_DIFFER] : undefined);
        assert.equal(inspected.proposalBlockers.includes(ALLERGY_DETAILS_DIFFER), outcome === 'blocked');
        assert.deepEqual(clearVisitItems(inspected).deferredItemIds, outcome === 'blocked' ? [item!.id] : []);
        const decided = await inspectAgentVisit({ ...f.row, appliedItemIds: [item!.id] }, [chart], null, signal, pdfText(`Paziente CF ${cfA}\nData visita: 17/11/2026\n${quote}`));
        assert.equal(decided.itemBlockers.has(item!.id) || decided.proposalBlockers.includes(ALLERGY_DETAILS_DIFFER), false);
        const review = { ...inspected, appliedItemIds: [pdf!.id] };
        if (outcome === 'new') {
            assert.ok(await prepareAgentItemDecision(review, item!.id, 'keep', signal));
            const written = seal.mock.calls.map(call => call.arguments[0]).find(Array.isArray)?.[0];
            assert.equal(written.reaction, 'orticaria');
            return;
        }
        if (outcome === 'blocked') assert.equal(await prepareAgentItemDecision(review, item!.id, 'keep', signal), null);
        else await assert.rejects(prepareAgentItemDecision(review, item!.id, 'keep', signal), new RegExp(AGENT_ITEM_IN_RECORD));
        assert.equal(seal.mock.calls.filter(call => Array.isArray(call.arguments[0])).length, 0);
    } finally { seal.mock.restore(); get.mock.restore(); f.close(); }
});

test('il sospetto resta fuori dal gesto unico e il riscontro non si separa dal PDF', async () => {
    for (const quote of ['Sospetta Malattia sintetica', 'Diagnosi di Malattia sintetica']) {
        const f = await fixture(cfA, false, { kind: 'diagnosis', values: { description: 'Malattia sintetica' }, quote });
        const get = mock.method(db.patients, 'get', async () => patient(cfA));
        try {
            const signal = new AbortController().signal;
            const review = await inspectAgentVisit(f.row, [patient(cfA)], null, signal, pdfText(`Paziente CF ${cfA}\nData visita: 17/11/2026\n${quote}`));
            const item = review.visit.items.find(candidate => candidate.kind === 'diagnosis')!;
            const doubt = quote.startsWith('Sospetta');
            assert.deepEqual(clearVisitItems(review).deferredItemIds, doubt ? [item.id] : []);
            assert.deepEqual(clearVisitItems(review, {}, { [item.id]: { attestation: 'to_verify' } }).deferredItemIds, []);
            if (!doubt) assert.equal(await prepareAgentItemDecision(review, item.id, 'keep', signal), null);
        } finally { get.mock.restore(); f.close(); }
    }
});

test('una negazione incerta ferma il gesto unico e non offre codici', async () => {
    const quote = 'Asma bronchiale, non dispnea';
    const f = await fixture(cfA, false, { kind: 'diagnosis', values: { description: 'Asma bronchiale', proposedCode: 'CA23', proposedSystem: 'ICD-11' }, quote });
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit(f.row, [patient(cfA)], null, signal, pdfText(`Paziente CF ${cfA}\nData visita: 17/11/2026\n${quote}`));
        const item = review.visit.items.find(candidate => candidate.kind === 'diagnosis')!;
        assert.equal(review.candidates?.has(item.id), false);
        assert.deepEqual(clearVisitItems(review).deferredItemIds, [item.id]);
        assert.equal(await prepareAgentItemDecision(review, item.id, 'keep', signal), null);
    } finally { f.close(); }
});

for (const [kind, field, other, stored, values, quote] of [
    ['diagnosis', 'diagnoses', 'exemptions', { code: 'E11.9', system: 'ICD-10', description: 'Diagnosi sintetica', date: new Date('2026-11-17') }, { description: 'Diagnosi sintetica', code: 'E11.9', system: 'ICD-10', date: '2026-11-17' }, 'Diagnosi sintetica E11.9 ICD-10 2026-11-17'],
    ['exemption', 'exemptions', 'diagnoses', '013', { code: '013' }, 'Esenzione 013'],
] as const) test(`a ${kind} already in the chart stays recognized when the ${other} list is unreadable`, async () => {
    const f = await fixture(cfA, false, { kind, values, quote });
    const current = { ...patient(cfA), [field]: [stored], [other]: LOCKED_DATA_PLACEHOLDER } as unknown as Patient;
    const get = mock.method(db.patients, 'get', async () => current);
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit(f.row, [current], null, signal, pdfText('Paziente CF ' + cfA + '\n' + quote));
        const item = review.visit.items.find(candidate => candidate.kind === kind)!;
        assert.equal(agentItemListUnreadable(review, item), false);
        assert.ok(review.inRecordItemIds.includes(item.id));
    } finally { get.mock.restore(); f.close(); }
});

test('a patient revision changed after the displayed review cannot be silently adopted', async () => {
    const f = await fixture();
    const original = db.patients.get;
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit(f.row, [patient(cfA)], null, signal, pdfText('Paziente CF ' + cfA));
        assert.deepEqual(review.blockers, []);
        db.patients.get = async () => ({ ...patient(cfA), version: 2 });
        await assert.rejects(prepareAgentApplication(review, signal), /scheda è cambiata/);
    } finally { db.patients.get = original; f.close(); }
});


test('a deposited note normalizes rich text and preserves the original provenance and plain transcription', async () => {
    const f = await fixture();
    const get = mock.method(db.patients, 'get', async () => patient(cfA));
    const quote = 'Sintesi clinica sintetica';
    const source = { sha256: 'a'.repeat(64), fileName: 'synthetic.pdf' };
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit(f.row, [patient(cfA)], null, signal, pdfText('Paziente CF ' + cfA));
        const formatted = `<p data-fixture="remove"><mark>${quote}</mark></p>`;
        const transcription = 'PA <120 e A & B\n**Controllo sintetico**';
        review.visit.items.push(
            { kind: 'note', id: randomUUID(), value: { text: formatted, quote, source } },
            { kind: 'transcription', id: randomUUID(), value: { text: transcription, quote, source } },
        );
        const application = await prepareAgentApplication(review, signal);
        assert.deepEqual(application?.items.map(item => item.kind), ['pdf', 'note', 'transcription']);
        const note = application?.items.find(item => item.kind === 'note');
        const transcript = application?.items.find(item => item.kind === 'transcription');
        assert.ok(note?.kind === 'note' && transcript?.kind === 'transcription');
        assert.equal(await db.openLocalDraft(note.values.content), `<p>${quote}</p>`);
        assert.equal(await db.openLocalDraft(transcript.values.content), transcription);
        assert.equal(review.visit.items.find(item => item.kind === 'note')?.value.text, formatted);
        const metadata = readPatientDiaryMetadata(await db.openLocalDraft(note.values.metadata));
        assert.equal(metadata.state, 'readable');
        assert.equal(metadata.value?.sourceLabel, 'Cassetta della visita');
        assert.deepEqual(metadata.value?.provenance, { visitId: f.row.id, source, quote });
    } finally { get.mock.restore(); f.close(); }
});

for (const [serviceName, category] of [
    ['colonscopia', 'procedure'], ['mammografia bilaterale', 'imaging'], ['RX polso-mano', 'imaging'], ['ecografia dell’addome', 'imaging'],
] as const) {
    test('WUL-1039: la cassetta conserva la prescrizione letterale di ' + serviceName, async () => {
        const quote = 'Si prescrive ' + serviceName;
        const f = await fixture(cfA, false, { kind: 'service', quote, values: { serviceName, prescribedAt: '2026-10-20' } });
        const query = mock.method(db.servicePrescriptions, 'query', () => ({ toArray: async () => [] }));
        const get = mock.method(db.patients, 'get', async () => patient(cfA));
        try {
            const signal = new AbortController().signal;
            const review = await inspectAgentVisit(f.row, [patient(cfA)], null, signal, pdfText('Paziente CF ' + cfA + '\nData referto: 20/10/2026\n' + quote));
            assert.deepEqual(review.proposalBlockers, []);
            const service = (await prepareAgentApplication(review, signal))?.items.find(item => item.kind === 'service');
            assert.equal(service?.values.category, category);
        } finally { get.mock.restore(); query.mock.restore(); f.close(); }
    });
}

test('service line items absent from the cited PDF cannot enter the no-doubts batch', async () => {
    const quote = 'Prestazione Sintetica prescritta il 2026-11-17';
    const f = await fixture(cfA, false, { kind: 'service', values: { serviceName: 'Prestazione Sintetica', prescribedAt: '2026-11-17', category: 'other', items: 'Esame aggiunto senza fonte' }, quote });
    const query = mock.method(db.servicePrescriptions, 'query', () => ({ toArray: async () => [] }));
    try {
        const review = await inspectAgentVisit(f.row, [patient(cfA)], null, new AbortController().signal, pdfText('Paziente CF ' + cfA + '\n' + quote));
        assert.deepEqual(review.blockers, []);
        assert.match(review.proposalBlockers.join(' '), /Voci della prestazione/);
    } finally { query.mock.restore(); f.close(); }
});

test('a reviewed observation preserves the reference range present in its source', async () => {
    const quote = 'LOINC 2345-7. Glucosio 100 mg/dL intervallo 70 110';
    const f = await fixture(cfA, false, { kind: 'observation', values: { code: '2345-7', display: 'Glucosio', value: '100', unitCode: 'mg/dL', unit: 'mg/dL', observedAt: '2026-11-17', refLow: '70', refHigh: '110', refText: '70 110' }, quote });
    const query = mock.method(db.observations, 'query', () => ({ toArray: async () => [] }));
    const get = mock.method(db.patients, 'get', async () => patient(cfA));
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit(f.row, [patient(cfA)], null, signal, pdfText('Paziente CF ' + cfA + '\n' + quote));
        const exam = review.visit.items.find(item => item.kind === 'observation') ?? assert.fail('missing exam');
        const decided = await prepareAgentItemDecision(review, exam.id, 'keep', signal);
        assert.ok(decided?.decision === 'keep' && decided.item.kind === 'observation');
        const { values } = decided.item;
        assert.equal(values.refLow, '70');
        assert.equal(values.refHigh, '110');
        assert.equal(values.refText, '70 110');
    } finally { get.mock.restore(); query.mock.restore(); f.close(); }
});


test('an observation code absent from its cited source remains a proposal with a coding doubt', async () => {
    const quote = 'Ceruloplasmina 30 mg/dL osservato il 2026-11-17';
    const f = await fixture(cfA, false, { kind: 'observation', values: { code: '2064-4', display: 'Ceruloplasmina', value: '30', unit: 'mg/dL', unitCode: 'mg/dL', observedAt: '2026-11-17' }, quote });
    const query = mock.method(db.observations, 'query', () => ({ toArray: async () => [] }));
    try {
        const review = await inspectAgentVisit(f.row, [patient(cfA)], null, new AbortController().signal, pdfText('Paziente CF ' + cfA + '\n' + quote));
        assert.deepEqual(review.blockers, []);
        assert.match(review.proposalBlockers.join(' '), /Codice dell’osservazione/);
    } finally { query.mock.restore(); f.close(); }
});

test('WUL-925: RefertoSpecialistico with specialist CF in header, footer, or signature passes without profile physician CF, while unlabeled CF blocks', async () => {
    const specialistCf = demoIdentifier(18);
    const reports = [
        `ASST Sintetica - U.O. Cardiologia - Medico refertante: Dott. Xset Zsample - C.F.: ${specialistCf}\nAssistito: Xdemo Zcase\nCodice fiscale assistito: ${cfA}`,
        `RefertoSpecialistico\nAssistito codice fiscale ${cfA}\nIl medico\nDott. Xset Zsample\nC.F.: ${specialistCf}`,
        `RefertoSpecialistico\nPaziente codice fiscale ${cfA}\nFirmato digitalmente da: ZSAMPLE XSET (CF: ${specialistCf})`,
    ];
    for (const text of reports) {
        const f = await fixture(cfA);
        try {
            const review = await inspectAgentVisit(f.row, [patient(cfA), patient(cfB)], null, new AbortController().signal, pdfText(text));
            assert.deepEqual(review.blockers, [], text);
            assert.equal(review.patient?.taxCode, cfA);
        } finally { f.close(); }
    }
    const f = await fixture(cfA);
    try {
        const blocked = await inspectAgentVisit(f.row, [patient(cfA), patient(cfB)], null, new AbortController().signal, pdfText(`Assistito codice fiscale ${cfA}\n${specialistCf}`));
        assert.ok(blocked.blockers.length > 0);
    } finally { f.close(); }
});

test('disconnect permits item review while an unverified deposit remains blocked', async () => {
    const f = await fixture();
    try {
        const signal = new AbortController().signal;
        const open = await inspectAgentVisit(f.row, [patient(cfA)], null, signal, pdfText('Paziente CF ' + cfA));
        assert.equal(agentItemDiscardAdmitted(open), true);
        const disconnected = await inspectAgentVisit({ ...f.row, agentDisconnected: true }, [patient(cfA)], null, signal, pdfText('Paziente CF ' + cfA));
        assert.equal(disconnected.agentDisconnected, true);
        assert.deepEqual(disconnected.blockers, open.blockers);
        assert.equal(agentItemDiscardAdmitted(disconnected), true);
        const revoked = await inspectAgentVisit({ ...f.row, reviewBlock: 'deposit_unverified' }, [patient(cfA)], null, signal, pdfText('Paziente CF ' + cfA));
        assert.equal(agentItemDiscardAdmitted(revoked), false);
    } finally { f.close(); }
});

const desktopOrigin = (evidence: string[] = []) => ({ channel: 'desktop_chat', basis: evidence.length ? 'chart' : 'model', sourceId: 'history', sourceRevision: 'synthetic-revision', evidence });
const desktopProposals = {
    therapy: { values: { drugName: 'Metformina', atc: 'A10BA02', dosage: '500 mg', status: 'active', startDate: '2026-12-03' }, origin: desktopOrigin(['ICD-11 5A11, presente · 2026-12-01']) },
    checkup: { values: { title: 'Controllo', date: '2027-01-02' }, origin: desktopOrigin() },
    diagnosis: { values: { description: 'Diabete mellito di tipo 2', code: '5A11', system: 'ICD-11', date: '2026-12-03' }, origin: desktopOrigin() },
};
async function desktopFixture(proposals: Partial<Record<keyof typeof desktopProposals, unknown>> = desktopProposals) {
    const f = await agentCassetteFixture([...AGENT_OPERATIONS, 'visita.proponi.controllo'], 'anthropic', true);
    db.setKey(f.masterKey);
    const visitId = randomUUID();
    const seal = (id: string, kind: AgentItemKind, value: unknown) => {
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        return { byteLength: bytes.length, envelope: sealAgentItemNode(f.mandate.publicKey, { mandateRef: f.mandate.id, visitId, itemId: id, kind }, bytes) };
    };
    let receipt = f.run(() => f.store.open(f.principal, visitId, seal(visitId, 'anchor', { fiscalCode: cfA, desktopPatientId: 'synthetic-' + cfA }).envelope));
    const ids: Partial<Record<keyof typeof desktopProposals, string>> = {};
    for (const [kind, value] of Object.entries(proposals) as [keyof typeof desktopProposals, unknown][]) {
        const id = ids[kind] = randomUUID();
        receipt = f.run(() => f.store.add(f.principal, visitId, receipt.revision, { id, kind, documentHash: null, ...seal(id, kind, value) }));
    }
    f.run(() => f.store.close(f.principal, visitId, receipt.revision));
    const [firstRow] = f.rows();
    assert.ok(firstRow);
    return { ids, row: { ...firstRow, appliedItemIds: [] }, close() { db.setKey(null); f.database.close(); } };
}

test('desktop chat proposals attested by the server are reviewed without a PDF and keep chart evidence apart from a model suggestion', async () => {
    const f = await desktopFixture();
    const queries = [mock.method(db.therapies, 'query', () => ({ toArray: async () => [] })),
        mock.method(db.checkups, 'query', () => ({ toArray: async () => [{ title: 'Controllo già fissato', date: new Date('2027-01-02'), status: 'pending' }] })),
        mock.method(db.patients, 'get', async () => patient(cfA))];
    const seal = mock.method(db, 'sealLocalDraft', async () => 'ENC:AAAA:BBBB');
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit({ ...f.row, desktopChat: true }, [patient(cfA)], null, signal);
        assert.deepEqual([review.blockers, review.proposalBlockers, [...review.itemBlockers]], [[], [MODEL_HYPOTHESIS_NEEDS_DECISION], []]);
        assert.equal(clearVisitItems(review).block, MODEL_HYPOTHESIS_NEEDS_DECISION);
        assert.equal(agentVisitAwaitsReview(review), false);
        assert.equal(await prepareAgentApplication(review, signal), null);
        const clear = await prepareAgentApplication(review, signal, undefined, {}, {}, true);
        assert.deepEqual([clear?.items.map(item => item.kind), clear?.deferredItemIds], [['therapy'], [f.ids.checkup, f.ids.diagnosis]]);
        const onlyHypotheses = { ...review, appliedItemIds: [f.ids.therapy!] };
        assert.equal(await prepareAgentApplication(onlyHypotheses, signal, undefined, {}, {}, true), null);
        const doubtful = { ...review, itemBlockers: new Map([[f.ids.therapy!, ['Verifica la terapia.']]]) };
        assert.equal(clearVisitItems(doubtful).block, MODEL_HYPOTHESIS_NEEDS_DECISION);
        const hypothesesDecided = { ...review, appliedItemIds: [f.ids.checkup!], discardedItemIds: [f.ids.diagnosis!] };
        assert.equal(agentVisitAwaitsReview(hypothesesDecided), true);
        assert.deepEqual((await prepareAgentApplication(hypothesesDecided, signal))?.items.map(item => item.kind), ['therapy']);
        const origins = Object.fromEntries(review.visit.items.map(item => [item.kind, desktopProposalOrigin(review, item)]));
        assert.deepEqual([origins.therapy?.basis, origins.therapy?.evidence, origins.checkup?.basis, origins.diagnosis?.basis],
            ['chart', ['ICD-11 5A11, presente · 2026-12-01'], 'model', 'model']);
        assert.equal(review.currentSummary.get(f.ids.checkup!), 'Controllo già fissato');
        const kept = await prepareAgentItemDecision(review, f.ids.checkup!, 'keep', signal);
        assert.deepEqual(kept && 'item' in kept && kept.item, { id: f.ids.checkup, kind: 'checkup', values: { title: 'Controllo', date: '2027-01-02', notes: 'ENC:AAAA:BBBB' } });
        assert.deepEqual(seal.mock.calls.at(-1)?.arguments, ['Proposta della chat desktop: ipotesi del modello, senza riscontro in scheda.']);
        const corrected = await prepareAgentItemDecision(review, f.ids.checkup!, 'correct', signal, { title: 'Controllo glicemico', date: '2027-02-01', notes: 'ignored' });
        assert.deepEqual(corrected && 'item' in corrected && corrected.item.values, { title: 'Controllo glicemico', date: '2027-02-01', notes: 'ENC:AAAA:BBBB' });
        const therapy = await prepareAgentItemDecision(review, f.ids.therapy!, 'correct', signal, { dosage: '500 mg due volte al giorno' });
        assert.equal(therapy && 'item' in therapy && therapy.item.kind === 'therapy' && therapy.item.values.dosage, '500 mg due volte al giorno');
        assert.equal((await prepareAgentItemDecision(review, f.ids.diagnosis!, 'keep', signal))?.decision, 'keep');
        assert.equal(await prepareAgentItemDecision(review, f.ids.checkup!, 'correct', signal, { title: 'Controllo', date: 'domani' }).catch(error => error.message), CHECKUP_SOURCE_UNVERIFIED);
    } finally { for (const query of [...queries, seal]) query.mock.restore(); f.close(); }
});

test('the same sealed content without the server attestation is not trusted as a desktop chat proposal', async () => {
    const f = await desktopFixture();
    const queries = [mock.method(db.therapies, 'query', () => ({ toArray: async () => [] })), mock.method(db.checkups, 'query', () => ({ toArray: async () => [] })),
        mock.method(db.patients, 'get', async () => patient(cfA))];
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit(f.row, [patient(cfA)], null, signal);
        assert.deepEqual(review.blockers, ['Manca una nota, una trascrizione o un PDF.']);
        assert.deepEqual(review.itemBlockers.get(f.ids.checkup!), [CHECKUP_SOURCE_UNVERIFIED]);
        assert.match(review.itemBlockers.get(f.ids.therapy!)!.join(' '), /non si trova nel PDF/u);
        assert.equal(review.visit.items.some(item => desktopProposalOrigin(review, item)), false);
        for (const id of Object.values(f.ids)) assert.equal(await prepareAgentItemDecision(review, id, 'keep', signal), null);
    } finally { for (const query of queries) query.mock.restore(); f.close(); }
});

test('an attested desktop proposal outside the typed contract can only be discarded', async () => {
    const f = await desktopFixture({
        therapy: { ...desktopProposals.therapy, values: { ...desktopProposals.therapy.values, dosage: '500 mg', note: 'testo libero' } },
        checkup: { ...desktopProposals.checkup, origin: { ...desktopOrigin(), basis: 'chart' } },
        diagnosis: { values: desktopProposals.diagnosis.values, quote: 'diabete mellito di tipo 2', source: { sha256: 'a'.repeat(64) } },
    });
    const queries = [mock.method(db.therapies, 'query', () => ({ toArray: async () => [] })), mock.method(db.checkups, 'query', () => ({ toArray: async () => [] })),
        mock.method(db.patients, 'get', async () => patient(cfA))];
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit({ ...f.row, desktopChat: true }, [patient(cfA)], null, signal);
        for (const id of Object.values(f.ids)) {
            assert.deepEqual(review.itemBlockers.get(id), [DESKTOP_PROPOSAL_UNREADABLE]);
            assert.equal(await prepareAgentItemDecision(review, id, 'keep', signal), null);
            assert.equal((await prepareAgentItemDecision(review, id, 'discard', signal))?.decision, 'discard');
        }
    } finally { for (const query of queries) query.mock.restore(); f.close(); }
});

test('la visita sigilla la diagnosi senza provenienza e rifiuta una correzione di soli metadati', async () => {
    const baseDiagnosis = desktopProposals.diagnosis;
    assert.ok(baseDiagnosis);
    const f = await desktopFixture({ diagnosis: baseDiagnosis });
    const read = mock.method(db.patients, 'get', async () => patient(cfA));
    const sealed: unknown[] = [];
    const seal = mock.method(db, 'sealLocalDraft', async (value: unknown) => { sealed.push(value); return 'ENC:AAAA:BBBB'; });
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit({ ...f.row, desktopChat: true }, [patient(cfA)], null, signal);
        const diagnosisId = f.ids.diagnosis;
        assert.ok(diagnosisId);
        const correct = (description: string) => prepareAgentItemDecision(review, diagnosisId, 'correct', signal, { description });
        await assert.rejects(correct('Documentato 16/11/2026; data del documento 16/11/2026'), /nome della diagnosi/u);
        assert.equal(sealed.length, 0);
        await correct('Diabete mellito di tipo 2 · Documentato 16/11/2026');
        assert.deepEqual(sealed, [[{ ...baseDiagnosis.values, id: diagnosisId, date: new Date('2026-12-03') }]]);
    } finally { read.mock.restore(); seal.mock.restore(); f.close(); }
    const polluted = await desktopFixture({ diagnosis: { ...baseDiagnosis, values: { ...baseDiagnosis.values, description: 'Diabete mellito di tipo 2 · Documentato 16/11/2026' } } });
    const readPolluted = mock.method(db.patients, 'get', async () => patient(cfA));
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit({ ...polluted.row, desktopChat: true }, [patient(cfA)], null, signal);
        const diagnosisId = polluted.ids.diagnosis;
        assert.ok(diagnosisId);
        assert.match((review.itemBlockers.get(diagnosisId) ?? []).join(' '), /Diabete mellito di tipo 2/u);
        assert.equal(await prepareAgentItemDecision(review, diagnosisId, 'keep', signal), null);
    } finally { readPolluted.mock.restore(); polluted.close(); }
});

for (const [dosage, status, equivalent] of [['5mg', 'active', true], ['10 mg', 'active', false], ['5 mg', 'suspended', false]] as const) {
    test('Confronto con la terapia in scheda ' + dosage + ' ' + status, async () => {
        const quote = 'Assume Farmaco sintetico 5 mg';
        const f = await fixture(cfA, false, { kind: 'therapy', quote, values: { drugName: 'Farmaco sintetico', dosage: '5 mg' } });
        const query = mock.method(db.therapies, 'query', () => ({ toArray: async () => [{ id: 'riga', version: 1, drugName: 'Farmaco sintetico', dosage, status }] }));
        try {
            const review = await inspectAgentVisit(f.row, [patient(cfA)], null, new AbortController().signal,
                pdfText('Paziente CF ' + cfA + '\nData visita 12/12/2026\n' + quote));
            const item = review.visit.items.find(row => row.kind === 'therapy')!;
            assert.equal(review.inRecordItemIds.includes(item.id), equivalent);
            assert.equal(review.itemBlockers.has(item.id), false);
            assert.equal(agentVisitAwaitsReview(review), equivalent);
            assert.match(review.currentSummary.get(item.id)!, /Farmaco sintetico/);
        } finally { query.mock.restore(); f.close(); }
    });
}

import { therapyCases } from './test-fixtures/visit-therapy-cases';
for (const [label, stored, dosage, status, extra, outcome] of therapyCases) test('Revisione, terapia: ' + label, async () => {
    const drugName = 'Ramipril', quote = ('Continua Ramipril ' + dosage).trim();
    const f = await fixture(cfA, false, { kind: 'therapy', quote, values: { drugName, ...(dosage && { dosage }) } });
    const row = { id: 'a', drugName, dosage: stored, status, version: 2 };
    const query = mock.method(db.therapies, 'query', () => ({ toArray: async () => extra ? [row, { ...row, id: 'b', dosage: '2,5 mg', status: extra }] : [row] }));
    const get = mock.method(db.patients, 'get', async () => patient(cfA));
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit(f.row, [patient(cfA)], null, signal, pdfText('Paziente CF ' + cfA + '\nData visita 12/12/2026\n' + quote));
        const id = review.visit.items.find(item => item.kind === 'therapy')!.id;
        assert.equal(agentVisitAwaitsReview(review), outcome === 'same');
        assert.equal(review.inRecordItemIds.includes(id), outcome === 'same');
        const plan = await prepareAgentApplication(review, signal, undefined, {}, {}, true);
        assert.equal(plan?.items.some(item => item.id === id), outcome === 'same');
        if (outcome !== 'same') assert.deepEqual(plan?.deferredItemIds, [id]);
        const single = await prepareAgentItemDecision(review, id, 'keep', signal);
        if (outcome === 'blocked') assert.equal(single, null);
        else {
            assert.ok(single && single.decision === 'keep' && single.item.kind === 'therapy');
            assert.deepEqual(single.item.therapyTarget, outcome === 'same' ? undefined : { therapyId: 'a', expectedVersion: 2 });
        }
    } finally { query.mock.restore(); get.mock.restore(); f.close(); }
});

test('lo stato scelto confronta la dose prima della decisione', async () => {
    const quote = 'Prescritto Ramipril 5 mg', drugName = 'Ramipril';
    const f = await fixture(cfA, false, { kind: 'therapy', quote, values: { drugName, dosage: '5 mg' } });
    const query = mock.method(db.therapies, 'query', () => ({ toArray: async () => [{ id: 'a', version: 3, drugName, dosage: '2,5 mg', status: 'active' }] }));
    const get = mock.method(db.patients, 'get', async () => patient(cfA));
    try {
        const signal = new AbortController().signal;
        const review = await inspectAgentVisit(f.row, [patient(cfA)], null, signal, pdfText('Paziente CF ' + cfA + '\nData visita 12/12/2026\n' + quote));
        const id = review.visit.items.find(item => item.kind === 'therapy')!.id;
        assert.deepEqual(review.itemNeeds.get(id), ['status']);
        const choice = { status: 'active' };
        assert.equal(await prepareAgentApplication(review, signal, undefined, {}, { [id]: choice }), null);
        assert.equal(await prepareAgentItemDecision(review, id, 'keep', signal, choice), null);
        assert.equal(await prepareAgentItemDecision(review, id, 'correct', signal, { ...choice, dosage: '10 mg' }), null);
    } finally { query.mock.restore(); get.mock.restore(); f.close(); }
});
