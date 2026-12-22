import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { agentCassetteFixture } from './test-fixtures/agent-cassette';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { AGENT_OPERATIONS } from './agent-mandate-contract';
import type { AgentItemKind } from './agent-cassette-crypto';
import { db, type Patient } from './db';
import { agentVisitAwaitsReview, clearVisitItems, inspectAgentVisit, prepareAgentApplication, prepareAgentItemDecision } from './agent-visit-review';

const cf = 'RSSMRA80A01F205X', signal = new AbortController().signal;
const patient: Patient = { id: 'synthetic-' + cf, taxCode: cf, firstName: 'Persona', lastName: 'Sintetica',
    address: '', phone: '', updatedAt: new Date(), createdAt: new Date(), version: 1 };
const wrongSubject = 'Controlla a chi si riferisce il passaggio.';
const reread = 'Rileggi il passaggio e aggiungi il dato a mano se pertinente.';
const unheard = 'Il passaggio citato non si trova nella trascrizione: controlla a chi si riferisce.';

type Proposal = { kind: 'allergy' | 'therapy' | 'diagnosis' | 'observation' | 'exemption'; values: Record<string, string>; quote: string };
const allergy: Proposal = { kind: 'allergy', values: { substance: 'penicillina' }, quote: 'allergica alla penicillina' };
const therapy: Proposal = { kind: 'therapy', values: { drugName: 'ramipril', dosage: '5 mg al mattino', status: 'active' }, quote: 'prende ramipril 5 mg al mattino' };
const diagnosis: Proposal = { kind: 'diagnosis', values: { description: 'psoriasi volgare sintetica' }, quote: 'psoriasi volgare sintetica' };

const emptyList = () => ({ toArray: async () => [] });
mock.method(db.therapies, 'query', emptyList);
mock.method(db.observations, 'query', emptyList);
mock.method(db.patients, 'get', async () => patient);
test.after(() => { mock.restoreAll(); db.setKey(null); });

const notePdf = (quote: string) => `Codice fiscale paziente: ${cf}\nData visita: 2026-12-12\n\nS: Visita sintetica di controllo.\nO: Condizioni stabili.\nA: Quadro invariato.\nP: Ricontrollo.\n\nPassi del dettato per i fatti strutturati:\n${quote}`;

async function inspect(proposal: Proposal, transcripts: string[], options: { fileName?: string; pdf?: string; decided?: boolean; patients?: Patient[] } = {}) {
    const { fileName = 'nota-visita.pdf', pdf = notePdf(proposal.quote), decided = false, patients = [patient] } = options;
    const f = await agentCassetteFixture([...AGENT_OPERATIONS, 'visita.proponi.allergia']);
    db.setKey(f.masterKey);
    const visitId = randomUUID();
    const seal = (itemId: string, kind: AgentItemKind, value: unknown) => {
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        return { envelope: sealAgentItemNode(f.mandate.publicKey, { mandateRef: f.mandate.id, visitId, itemId, kind }, bytes), byteLength: bytes.length };
    };
    let receipt = f.run(() => f.store.open(f.principal, visitId, seal(visitId, 'anchor', { fiscalCode: cf, firstName: 'Persona', lastName: 'Sintetica' }).envelope));
    const add = (kind: Exclude<AgentItemKind, 'anchor'>, value: unknown, documentHash: string | null = null) => {
        const id = randomUUID();
        receipt = f.run(() => f.store.add(f.principal, visitId, receipt.revision, { id, kind, ...seal(id, kind, value), documentHash }));
        return id;
    };
    const bytes = Buffer.from(pdf), sha256 = createHash('sha256').update(bytes).digest('hex');
    add('pdf', { name: fileName, base64: bytes.toString('base64') }, sha256);
    const transcriptIds = transcripts.map(text => add('transcription', { text }));
    const itemId = add(proposal.kind, { values: proposal.values, quote: proposal.quote, source: { sha256, fileName } });
    f.run(() => f.store.close(f.principal, visitId, receipt.revision));
    const [row] = f.rows();
    assert.ok(row);
    f.database.close();
    const review = await inspectAgentVisit({ ...row, appliedItemIds: decided ? transcriptIds : [] }, patients, null, signal,
        async value => ({ text: new TextDecoder().decode(value), beyondText: false }), patients.length ? undefined : 'ambulatorio-sintetico');
    assert.deepEqual(review.blockers, []);
    return { review, itemId, messages: review.itemBlockers.get(itemId) ?? [], deferred: clearVisitItems(review).deferredItemIds.includes(itemId) };
}

for (const [transcript, proposal, message, excluded] of [
    ['La moglie allergica alla penicillina.', allergy, wrongSubject, true],
    ['La moglie prende ramipril 5 mg al mattino.', therapy, reread, false],
    ['Oggi la moglie è\r\nallergica alla penicillina.', allergy, wrongSubject, true],
    ['Da un mese non prende ramipril 5 mg al mattino.', therapy, reread, false],
    ['Dovrebbe dire se prende ramipril 5 mg al mattino.', therapy, 'Verifica lo stato della terapia nella fonte.', false],
    ['Il padre aveva psoriasi volgare sintetica.', diagnosis, wrongSubject, true],
    ['La sorella ha psoriasi volgare sintetica, la paziente no.', diagnosis, wrongSubject, true],
    ['Anamnesi familiare:\npsoriasi volgare sintetica', diagnosis, wrongSubject, true],
    ['Il marito porta LOINC 2345-7. Glucosio 100 mg/dL di ieri.',
        { kind: 'observation', values: { code: '2345-7', display: 'Glucosio', value: '100', unit: 'mg/dL', unitCode: 'mg/dL' }, quote: 'LOINC 2345-7. Glucosio 100 mg/dL' }, reread, false],
    ['La moglie ha esenzione 013 da anni.', { kind: 'exemption', values: { code: '013' }, quote: 'esenzione 013 da anni' }, reread, false],
] as const) test('la citazione isolata si rilegge nel dettato: ' + transcript, async () => {
    const { review, itemId, messages, deferred } = await inspect(proposal, [transcript]);
    assert.ok(messages.includes(message), messages.join(' | '));
    assert.equal(review.excluded?.has(itemId), excluded);
    assert.equal(deferred, true);
    assert.equal(agentVisitAwaitsReview(review), false);
    const plan = await prepareAgentApplication(review, signal, undefined, {}, {}, true);
    assert.deepEqual(plan?.deferredItemIds, [itemId]);
    assert.equal(plan?.items.some(item => item.id === itemId), false);
    assert.equal(await prepareAgentItemDecision(review, itemId, 'keep', signal), null);
    assert.equal((await prepareAgentItemDecision(review, itemId, 'discard', signal))?.decision, 'discard');
});

for (const [proposal, transcript] of [
    [allergy, 'La paziente è allergica alla penicillina. La moglie sta bene.'],
    [allergy, 'La moglie sta bene.\n\nallergica alla penicillina, peso stabile'],
    [therapy, 'La paziente prende ramipril 5 mg al mattino.'],
    [diagnosis, 'Presenta psoriasi volgare sintetica in trattamento.'],
] as const) test('la stessa voce del paziente resta chiara: ' + transcript, async () => {
    const { review, itemId, messages, deferred } = await inspect(proposal, [transcript]);
    assert.deepEqual(messages, []);
    assert.equal(deferred, false);
    assert.equal(agentVisitAwaitsReview(review), true);
    assert.equal((await prepareAgentItemDecision(review, itemId, 'keep', signal))?.decision, 'keep');
});

test('una terapia fermata dal dettato resta correggibile dal medico', async () => {
    const { review, itemId } = await inspect(therapy, ['La moglie prende ramipril 5 mg al mattino.']);
    const decision = await prepareAgentItemDecision(review, itemId, 'correct', signal, { dosage: '10 mg al mattino' });
    assert.equal(decision?.decision, 'correct');
});

test('un sospetto dettato prima della citazione chiede la scelta del medico', async () => {
    const { review, itemId, messages, deferred } = await inspect(diagnosis, ['Sospetta psoriasi volgare sintetica.']);
    assert.deepEqual(messages, []);
    assert.equal(review.attestations?.get(itemId)?.status, 'to_verify');
    assert.equal(deferred, true);
});

const repeated: Proposal = { ...allergy, quote: 'allergia alla penicillina' };
const own = 'La paziente riferisce allergia alla penicillina.', wife = 'La moglie ha allergia alla penicillina.';
for (const transcripts of [[own + '\n' + wife], [own, wife], [wife, own]]) test('citazione ripetuta in ' + transcripts.length + ' trascrizioni: ' + transcripts[0], async () => {
    const { review, itemId, messages } = await inspect(repeated, transcripts);
    assert.deepEqual(messages, [wrongSubject]);
    assert.equal(review.excluded?.has(itemId), false);
});

test('la trascrizione già registrata continua a valere per le voci in attesa', async () => {
    const { messages } = await inspect(allergy, ['La moglie allergica alla penicillina.'], { decided: true });
    assert.deepEqual(messages, [wrongSubject]);
});

for (const fileName of ['nota-visita.pdf', 'trascrizione-visita.pdf']) test('una citazione assente dal dettato non è verificabile: ' + fileName, async () => {
    const { messages, deferred } = await inspect(allergy, ['Visita sintetica senza altri riferimenti.'], { fileName });
    assert.deepEqual(messages, [unheard]);
    assert.equal(deferred, true);
});

test('senza trascrizione la nota si legge come prima', async () => {
    assert.deepEqual((await inspect(allergy, [])).messages, []);
});

test('un referto citato e assente dal dettato resta come prima, con lo stesso riscontro', async () => {
    const report = { fileName: 'referto.pdf', pdf: `Paziente CF ${cf}\nData referto: 12/12/2026\nLa paziente è allergica alla penicillina.` };
    const { review, itemId, messages, deferred } = await inspect(allergy, ['Visita sintetica senza altri riferimenti.'], report);
    assert.deepEqual(messages, []);
    assert.equal(deferred, false);
    assert.equal(review.attestations?.get(itemId)?.status, 'documented');
    assert.deepEqual((await inspect(allergy, ['La moglie allergica alla penicillina.'], report)).messages, [wrongSubject]);
});

test('la prima visita di un nuovo paziente ferma la stessa voce', async () => {
    const identity = { taxCode: cf, firstName: 'Persona', lastName: 'Sintetica' };
    const { review, itemId, messages, deferred } = await inspect(allergy, ['La moglie allergica alla penicillina.'], { patients: [] });
    assert.deepEqual(messages, [wrongSubject]);
    assert.equal(deferred, true);
    assert.equal(agentVisitAwaitsReview(review, identity), false);
    const plan = await prepareAgentApplication(review, signal, identity, {}, {}, true);
    assert.deepEqual(plan?.deferredItemIds, [itemId]);
});

const rewritten = [['→', '->'], ['←', '<-'], ['↔', '<->'], ['≥', '>='], ['≤', '<='], ['≠', '!='], ['≈', '~'], ['\u2014', '-'], ['–', '-'], ['−', '-'],
    ['‘', "'"], ['’', "'"], ['“', '"'], ['”', '"'], ['…', '...'], ['₀₁₂₃₄₅₆₇₈₉', '0123456789'], ['⁰¹⁴⁵⁶⁷⁸⁹', '01456789'],
    ['α', 'alfa'], ['β', 'beta'], ['γ', 'gamma'], ['δ', 'delta'], ['Δ', 'delta'], ['μ', 'u'], ['✓', 'OK'], ['✔', 'OK'], ['✗', 'NO'], ['✘', 'NO'], ['\u00a0', ' ']] as const;
for (const [spoken, written] of rewritten) test('il segno ' + spoken + ' riscritto nella nota si ritrova nel dettato', async () => {
    const quote = (sign: string) => `Riferisce allergia alla penicillina ${sign} grave`;
    const read = async (sign: string, transcripts: string[]) => (await inspect({ ...allergy, quote: quote(sign) }, transcripts)).messages;
    assert.deepEqual(await read(written, [quote(spoken) + '.']), await read(written, []));
    assert.equal((await read(spoken, [quote(spoken) + '.'])).includes(unheard), false);
});

test('maiuscole, a capo, accenti scomposti e apostrofi non nascondono la citazione', async () => {
    const quote = "RIFERISCE PERCHÉ L'ALLERGIA ALLA PENICILLINA";
    const { messages } = await inspect({ ...allergy, quote }, ['Riferisce perche\u0301\nl’allergia  alla\r\npenicillina.']);
    assert.deepEqual(messages, []);
});

test('un valore con lettere greche non diventa diverso dal dettato', async () => {
    const quote = 'Riferisce allergia ai β-lattamici';
    assert.deepEqual((await inspect({ kind: 'allergy', values: { substance: 'β-lattamici' }, quote }, [quote + '.'])).messages, []);
});
