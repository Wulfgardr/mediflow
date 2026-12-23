import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { agentCassetteFixture } from './test-fixtures/agent-cassette';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { AGENT_OPERATIONS } from './agent-mandate-contract';
import type { AgentItemKind } from './agent-cassette-crypto';
import { db, type Patient } from './db';
import { prepareTranscript, reviewAgentFact } from './agent-visit-facts';
import { agentVisitAwaitsReview, clearVisitItems, inspectAgentVisit, prepareAgentApplication, prepareAgentItemDecision } from './agent-visit-review';

const cf = 'RSSMRA80A01F205X', signal = new AbortController().signal;
const patient: Patient = { id: 'synthetic-' + cf, taxCode: cf, firstName: 'Persona', lastName: 'Sintetica',
    address: '', phone: '', updatedAt: new Date(), createdAt: new Date(), version: 1 };
const subject = (shown: string) => `Nel dettato: «${shown}» Controlla a chi si riferisce.`;
const denied = (shown: string) => `Nel dettato c’è una negazione: «${shown}» Controlla se riguarda questa voce.`;
const status = (shown: string) => `Nel dettato: «${shown}» Verifica lo stato della terapia nella fonte.`;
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
    return { review, itemId, messages: [...review.itemBlockers.get(itemId) ?? [], review.statusMessages?.get(itemId)].filter((value): value is string => Boolean(value)), deferred: clearVisitItems(review).deferredItemIds.includes(itemId) };
}

for (const [transcript, proposal, message, excluded, shown = transcript.replace('...', '…').replace(/[\r\n]+/gu, ' / ')] of [
    ['La moglie allergica alla penicillina.', allergy, subject, true],
    ['La moglie è… allergica alla penicillina.', allergy, subject, true],
    ['La moglie è...\nallergica alla penicillina.', allergy, subject, true],
    ['Da un mese non… prende ramipril 5 mg al mattino.', therapy, denied, false],
    ['Oggi la moglie è\n\nallergica alla penicillina.', allergy, subject, true],
    ['Oggi la moglie è\rallergica alla penicillina.', allergy, subject, true],
    ['La moglie, 72 anni:\nallergica alla penicillina.', allergy, subject, true],
    ['La moglie sta bene;\nprende ramipril 5 mg al mattino.', therapy, subject, false],
    ['Anamnesi familiare:\n\npsoriasi volgare sintetica', diagnosis, subject, true],
    ['Anamnesi familiare:\ndiabete mellito.\npsoriasi volgare sintetica.', diagnosis, subject, true, 'Anamnesi familiare: / psoriasi volgare sintetica.'],
    ['La paziente non è, che lei sappia, allergica alla penicillina.', allergy, denied, false],
    ['Non ha ipertensione, psoriasi volgare sintetica, cardiopatia.', diagnosis, denied, false],
    ['Non ha psoriasi volgare sintetica, prende ramipril.', diagnosis, denied, true],
    ['È allergica alla penicillina, non ha allergie note.', allergy, denied, false],
    ['Prende ramipril 5 mg al mattino, non lo tollera.', therapy, denied, false],
    ['Prende ramipril 5 mg al mattino, non ha mai iniziato.', therapy, denied, false],
    ['Prende ramipril 5 mg al mattino, non ha continuato.', therapy, denied, false],
    ['La moglie non ha febbre, prende ramipril 5 mg al mattino.', therapy, subject, false],
    ['La moglie prende ramipril 5 mg al mattino.', therapy, subject, false],
    ['Oggi la moglie è\r\nallergica alla penicillina.', allergy, subject, true],
    ['Da un mese non prende ramipril 5 mg al mattino.', therapy, denied, false],
    ['Dovrebbe dire se prende ramipril 5 mg al mattino.', therapy, status, false],
    ['Il padre aveva psoriasi volgare sintetica.', diagnosis, subject, true],
    ['La sorella ha psoriasi volgare sintetica, la paziente no.', diagnosis, subject, true],
    ['Anamnesi familiare:\npsoriasi volgare sintetica', diagnosis, subject, true],
    ['Il marito porta LOINC 2345-7. Glucosio 100 mg/dL di ieri.',
        { kind: 'observation', values: { code: '2345-7', display: 'Glucosio', value: '100', unit: 'mg/dL', unitCode: 'mg/dL' }, quote: 'LOINC 2345-7. Glucosio 100 mg/dL' }, subject, false],
    ['La moglie ha esenzione 013 da anni.', { kind: 'exemption', values: { code: '013' }, quote: 'esenzione 013 da anni' }, subject, false],
] as const) test('la citazione isolata si rilegge nel dettato: ' + transcript, async () => {
    const { review, itemId, messages, deferred } = await inspect(proposal, [transcript]);
    assert.deepEqual(messages, [message(shown)]);
    assert.equal(review.excluded?.has(itemId), excluded);
    assert.equal(deferred, true);
    assert.equal(agentVisitAwaitsReview(review), false);
    const plan = await prepareAgentApplication(review, signal, undefined, {}, {}, true);
    assert.deepEqual(plan?.deferredItemIds, [itemId]);
    assert.equal(plan?.items.some(item => item.id === itemId), false);
    assert.equal(await prepareAgentItemDecision(review, itemId, 'keep', signal), null);
    assert.equal((await prepareAgentItemDecision(review, itemId, 'discard', signal))?.decision, 'discard');
});

for (const [parts, proposal, message] of [
    [['Oggi la moglie è', 'allergica alla penicillina.'], allergy, subject],
    [['Da un mese non', 'prende ramipril 5 mg al mattino.'], therapy, denied],
    [['Anamnesi familiare:', 'psoriasi volgare sintetica'], diagnosis, subject],
] as const) test('una frase divisa fra due trascrizioni conserva il soggetto: ' + parts.join(' / '), async () => {
    const { messages, deferred } = await inspect(proposal, [...parts]);
    assert.deepEqual(messages, [message(parts.join(' / '))]);
    assert.equal(deferred, true);
});

const course: Proposal = { ...therapy, quote: 'In terapia con ramipril 5 mg al mattino' };
const attack: Proposal = { kind: 'diagnosis', values: { description: 'tia' }, quote: 'tia nel 2022' };
const allergyNoun: Proposal = { ...allergy, quote: 'allergia alla penicillina' };
for (const [proposal, ...transcripts] of [
    [allergyNoun, 'Allergia alla penicillina. Esclusa.'],
    [allergyNoun, 'La madre riferisce anche la sua allergia alla penicillina.'],
    [therapy, 'Non è vero che il paziente', 'Prende ramipril 5 mg al mattino.'],
    [therapy, 'Prende ramipril 5 mg al mattino. Sospeso ieri.'],
    [allergy, 'È allergica alla penicillina. Falso allarme.'],
    [allergy, 'Non è affatto\nAllergica alla penicillina.'],
    [therapy, 'La figlia riferisce che prende ramipril 5 mg al mattino.'],
    [therapy, 'La madre non ha febbre, non ha tosse, non ha nausea, non ha dolore, prende ramipril 5 mg al mattino, il paziente assume metformina.'],
    [therapy, 'La figlia che accompagna il paziente prende ramipril 5 mg al mattino.'],
    [therapy, 'Non prende più il ramipril, prende ramipril 5 mg al mattino.'],
    [therapy, 'Non ricorda se prende la cardioaspirina, prende ramipril 5 mg al mattino.'],
    [course, 'In terapia con ramipril 5 mg al mattino, il paziente nega l’assunzione.'],
    [course, 'In terapia con ramipril 5 mg al mattino, senza averlo mai assunto.'],
    [attack, 'Nega TIA nel 2022.'],
    [therapy, 'La moglie', 'Prende ramipril 5 mg al mattino.'],
    [therapy, 'La moglie', 'PRENDE RAMIPRIL 5 MG AL MATTINO.'],
    [allergy, 'La madre', 'ALLERGICA ALLA PENICILLINA'],
    [allergy, 'La moglie è... allergica alla penicillina.'],
    [therapy, 'Non', 'Prende ramipril 5 mg al mattino.'],
    ...['\n', '\n\n', '\r', '\r\n'].flatMap(gap => ['La moglie', 'Non'].map(start => [therapy, start + gap + 'Prende ramipril 5 mg al mattino.'] as const)),
    [allergyNoun, 'La madre riferisce la propria allergia alla penicillina.'],
    [allergyNoun, 'La madre riferisce una sua allergia alla penicillina.'],
    [allergyNoun, 'La madre riferisce la propria', 'Allergia alla penicillina.'],
    [diagnosis, 'Non ha cardiopatia, è seguita per psoriasi volgare sintetica.'],
    [{ ...diagnosis, values: { description: 'dolore toracico' }, quote: 'dolore toracico' }, 'Nega dolore toracico, è in buone condizioni.'],
    [allergy, 'La moglie Rosa', 'Allergica alla penicillina.'],
    [diagnosis, 'Presenta psoriasi volgare sintetica? No.'],
] as const) test('una voce negata o di un’altra persona non entra con il gesto unico: ' + JSON.stringify(transcripts), async () => {
    const { review, itemId, messages, deferred } = await inspect(proposal, transcripts);
    assert.equal(deferred, true);
    assert.ok(messages.length);
    assert.equal(agentVisitAwaitsReview(review), false);
    assert.deepEqual((await prepareAgentApplication(review, signal, undefined, {}, {}, true))?.deferredItemIds, [itemId]);
    assert.equal(await prepareAgentItemDecision(review, itemId, 'keep', signal), null);
});

const mixed = 'La paziente non ha febbre e prende ramipril 5 mg al mattino, nessun edema, senza tosse, è allergica alla penicillina e non lamenta prurito, presenta psoriasi volgare sintetica.';
const inline = 'Anamnesi familiare: padre iperteso, madre diabetica. La paziente ha psoriasi volgare sintetica. È allergica alla penicillina. Prende ramipril 5 mg al mattino.';
for (const [proposal, ...transcripts] of [
    [therapy, 'Lo accompagna la figlia, il paziente prende ramipril 5 mg al mattino.'],
    [therapy, 'La moglie conferma che il paziente prende ramipril 5 mg al mattino.'],
    [allergyNoun, 'Alla visita col marito la paziente riferisce allergia alla penicillina.'],
    [therapy, 'Prende ramipril 5 mg al mattino. Non fuma.'],
    [therapy, 'Prende ramipril 5 mg al mattino. Sospesa la metformina.'],
    [allergyNoun, 'Riferisce allergia alla penicillina, nega altre allergie.'],
    [therapy, 'Non prende più la cardioaspirina, prende ramipril 5 mg al mattino.'],
    [allergyNoun, 'Non ha portato i referti ma riferisce allergia alla penicillina.'],
    [therapy, 'Nessuna caduta recente, prende ramipril 5 mg al mattino.'],
    [allergy, 'La paziente è allergica alla penicillina. La moglie sta bene.'],
    [allergy, 'La moglie sta bene.\n\nallergica alla penicillina, peso stabile'],
    [allergy, 'La moglie sta bene', 'La paziente è allergica alla penicillina.'],
    [allergy, 'La moglie sta bene… La paziente è allergica alla penicillina.'],
    [therapy, 'La paziente prende ramipril 5 mg al mattino.'],
    [therapy, 'Confermo che prende ramipril 5 mg al mattino. Ripeto, prende ramipril 5 mg al mattino.'],
    [therapy, 'Anamnesi familiare: padre iperteso.\nprende ramipril 5 mg al mattino.'],
    [therapy, 'Prende ramipril 5 mg al mattino, non ha effetti collaterali e dorme bene.'],
    [therapy, 'Nega febbre né tosse o dispnea, prende ramipril 5 mg al mattino.'],
    [therapy, 'Non fuma e non beve, prende ramipril 5 mg al mattino.'],
    [therapy, 'Non ha mai fumato, prende ramipril 5 mg al mattino.'],
    [therapy, 'La paziente vive sola\nPrende ramipril 5 mg al mattino\nÈ allergica alla penicillina\nPresenta psoriasi volgare sintetica'],
    [allergy, 'La paziente vive sola\nPrende ramipril 5 mg al mattino\nÈ allergica alla penicillina\nPresenta psoriasi volgare sintetica'],
    [allergy, 'Allergie:\nallergica alla penicillina\nTerapia:\nprende ramipril 5 mg al mattino'],
    [diagnosis, 'Presenta psoriasi volgare sintetica in trattamento.'],
    [diagnosis, mixed], [allergy, mixed], [therapy, mixed],
    [diagnosis, inline], [allergy, inline], [therapy, inline],
] as const) test('la voce ' + proposal.kind + ' del paziente resta chiara: ' + transcripts.join(' / '), async () => {
    const { review, itemId, messages, deferred } = await inspect(proposal, transcripts);
    assert.deepEqual(messages, []);
    assert.equal(deferred, false);
    assert.equal(agentVisitAwaitsReview(review), true);
    assert.equal((await prepareAgentItemDecision(review, itemId, 'keep', signal))?.decision, 'keep');
});

test('la frase lunga del dettato si mostra tagliata dopo una parola intera', async () => {
    const speech = 'La moglie esce per la spesa ' + 'e per la passeggiata quotidiana '.repeat(20) + 'e prende ramipril 5 mg al mattino.';
    const { messages: [message = ''] } = await inspect(therapy, [speech]);
    assert.match(message ?? '', /«La moglie .* … .*prende ramipril 5 mg al mattino\.»/u);
    assert.ok(message && message.length <= 320);
    const middle = 'Storia clinica '.repeat(30) + 'la madre riferisce che prende ramipril 5 mg al mattino ' + 'secondo il racconto '.repeat(30);
    assert.match((await inspect(therapy, [middle])).messages[0] ?? '', /«… .*la madre riferisce che prende ramipril 5 mg al mattino .*…»/u);
});

test('due date documento restano ambigue anche fuori dal secolo', () => {
    const quote = 'LOINC 2345-7. Glucosio 100 mg/dL', values = { code: '2345-7', display: 'Glucosio', value: '100', unit: 'mg/dL', unitCode: 'mg/dL' };
    const read = (dates: string) => reviewAgentFact('observation', values, `Paziente CF ${cf}\n${dates}\n${quote}`, quote, 'referto.pdf')?.values.observedAt;
    assert.equal(read('Data referto: 12/12/2026'), '2026-12-12');
    for (const year of ['1026', '2206']) assert.equal(read(`Data referto: 12/12/2026\nData prelievo: 12/12/${year}`), '');
});

test('spazi consecutivi e citazioni ripetute si rileggono in tempo proporzionale', () => {
    for (const fragment of [' ', therapy.quote + ', ', therapy.quote + '. ', 'non ha febbre, ']) {
        const speech = fragment.repeat(Math.floor((120000 - therapy.quote.length) / fragment.length)) + therapy.quote;
        const start = performance.now(), read = prepareTranscript([speech]);
        for (let i = 0; i < 40; i++) assert.deepEqual(reviewAgentFact('therapy', therapy.values, notePdf(therapy.quote), therapy.quote, 'nota-visita.pdf', read)?.reviewBlockers, []);
        assert.ok(performance.now() - start < 300, fragment);
    }
});

test('un dettato pulito non toglie il blocco trovato nella nota', async () => {
    for (const [proposal, line, clean, excluded] of [
        [allergy, 'La moglie è allergica alla penicillina.', 'La paziente è allergica alla penicillina.', true],
        [therapy, 'Non prende ramipril 5 mg al mattino.', 'La paziente prende ramipril 5 mg al mattino.', false],
    ] as const) {
        const pdf = notePdf(line), alone = await inspect(proposal, [], { pdf }), heard = await inspect(proposal, [clean], { pdf });
        assert.ok(alone.messages.length);
        assert.deepEqual(heard.messages, alone.messages);
        assert.equal(heard.review.excluded?.has(heard.itemId), excluded);
        assert.equal(heard.deferred, true);
    }
});

test('una terapia fermata dal dettato resta correggibile dal medico', async () => {
    const { review, itemId } = await inspect(therapy, ['La moglie prende ramipril 5 mg al mattino.']);
    const decision = await prepareAgentItemDecision(review, itemId, 'correct', signal, { dosage: '10 mg al mattino' });
    assert.equal(decision?.decision, 'correct');
});

const dose: Proposal = { kind: 'therapy', values: { drugName: 'ramipril', dosage: '5 mg al mattino' }, quote: 'ramipril 5 mg al mattino' };
for (const [fileName, pdf] of [
    ['nota-visita.pdf', notePdf('Prosegue ramipril 5 mg al mattino.')],
    ['referto.pdf', `Paziente CF ${cf}\nData referto: 12/12/2026\nLa paziente è in terapia con ramipril 5 mg al mattino.`],
] as const) test('lo stato scritto nella fonte cede solo a un dettato diverso o ipotetico: ' + fileName, async () => {
    const read = async (transcript: string) => (await inspect(dose, [transcript], { fileName, pdf })).messages;
    for (const silent of ['Confermo ramipril 5 mg al mattino.', 'Terapia: ramipril 5 mg al mattino, bisoprololo 2,5 mg.']) assert.deepEqual(await read(silent), []);
    for (const other of ['Ha smesso ramipril 5 mg al mattino.', 'Forse prende ramipril 5 mg al mattino.']) assert.ok((await read(other)).includes(status(other)), other);
});

test('un dettato lungo su una sola riga si rilegge senza bloccare la pagina', () => {
    const speech = 'Sta bene e cammina ogni giorno per mezz’ora. '.repeat(2600) + 'Presenta psoriasi volgare sintetica.';
    const start = performance.now();
    const fact = reviewAgentFact('diagnosis', diagnosis.values, notePdf(diagnosis.quote), diagnosis.quote, 'nota-visita.pdf', [speech]);
    assert.deepEqual(fact?.reviewBlockers, []);
    assert.ok(performance.now() - start < 3000);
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
    assert.deepEqual(messages, [subject(wife)]);
    assert.equal(review.excluded?.has(itemId), false);
});

test('la trascrizione già registrata continua a valere per le voci in attesa', async () => {
    const { messages } = await inspect(allergy, ['La moglie allergica alla penicillina.'], { decided: true });
    assert.deepEqual(messages, [subject('La moglie allergica alla penicillina.')]);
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
    assert.deepEqual((await inspect(allergy, ['La moglie allergica alla penicillina.'], report)).messages, [subject('La moglie allergica alla penicillina.')]);
});

test('la prima visita di un nuovo paziente ferma la stessa voce', async () => {
    const identity = { taxCode: cf, firstName: 'Persona', lastName: 'Sintetica' };
    const { review, itemId, messages, deferred } = await inspect(allergy, ['La moglie allergica alla penicillina.'], { patients: [] });
    assert.deepEqual(messages, [subject('La moglie allergica alla penicillina.')]);
    assert.equal(deferred, true);
    assert.equal(agentVisitAwaitsReview(review, identity), false);
    const plan = await prepareAgentApplication(review, signal, identity, {}, {}, true);
    assert.deepEqual(plan?.deferredItemIds, [itemId]);
    const chosen = await prepareAgentApplication(review, signal, identity, { [itemId]: { decision: 'correct', correction: { attribution: 'patient' } } });
    assert.deepEqual(chosen?.decisions, [{ itemId, decision: 'correct' }]);
    assert.equal(chosen?.items.filter(item => item.id === itemId).length, 1);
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

const attribution = { attribution: 'patient' };
const exemption: Proposal = { kind: 'exemption', values: { code: '013' }, quote: 'esenzione 013' };
for (const proposal of [allergyNoun, therapy, diagnosis, exemption]) test('È del paziente vale solo per la singola ' + proposal.kind, async () => {
    const line = 'La madre riferisce anche la sua ' + proposal.quote + '.';
    for (const [pdf, speech] of [[notePdf(line), []], [notePdf(proposal.quote), [line]]] as const) {
        const { review, itemId, deferred, messages } = await inspect(proposal, [...speech], { pdf });
        assert.equal(deferred, true);
        assert.ok(messages.some(message => message.includes(line)), JSON.stringify(messages));
        assert.equal(await prepareAgentApplication(review, signal, undefined, {}, { [itemId]: attribution }), null);
        assert.equal(await prepareAgentItemDecision(review, itemId, 'keep', signal, attribution), null);
        const confirmed = await prepareAgentItemDecision(review, itemId, 'correct', signal, attribution);
        assert.ok(confirmed?.decision === 'correct');
        const { item } = confirmed;
        if (item.kind === 'allergy') assert.deepEqual(await db.openLocalDraft(item.values.allergies), [{ id: itemId, substance: 'penicillina', attestation: { status: 'reported' } }]);
        if (item.kind === 'diagnosis') assert.match(JSON.stringify(await db.openLocalDraft(item.values.diagnoses)), /"status":"reported"/u);
        if (item.kind === 'therapy') assert.equal(item.values.reportSource, speech.length ? 'clinician' : 'caregiver');
        assert.equal(await prepareAgentItemDecision({ ...review, desktopChat: true }, itemId, 'correct', signal, attribution), null);
    }
});

test('la conferma del soggetto non sostituisce gli altri controlli', async () => {
    const wrong: Proposal[] = [{ ...allergy, values: { substance: 'nichel' } }, { ...therapy, values: { ...therapy.values, dosage: '50 mg' } }, { ...therapy, values: { ...therapy.values, dosage: '5 g' } },
        { ...exemption, values: { code: '048' } }, { ...diagnosis, values: { ...diagnosis.values, code: 'AB12', system: 'ICD-11' } }];
    for (const proposal of wrong) {
        const { review, itemId } = await inspect(proposal, ['La madre ' + proposal.quote + '.']);
        assert.equal(await prepareAgentItemDecision(review, itemId, 'correct', signal, attribution), null, proposal.kind);
    }
    const { review, itemId } = await inspect(dose, ['La moglie assume ramipril 5 mg al mattino.']);
    assert.equal(await prepareAgentItemDecision(review, itemId, 'correct', signal, attribution), null);
    const decision = await prepareAgentItemDecision(review, itemId, 'correct', signal, { ...attribution, status: 'active', dosage: '500 mg' });
    assert.ok(decision?.decision === 'correct' && decision.item.kind === 'therapy');
    assert.equal(decision.item.values.dosage, dose.values.dosage);
});

const psoriasis: Proposal = { kind: 'diagnosis', quote: 'psoriasi volgare', values: { description: 'psoriasi volgare' } };
for (const [proposal, line] of [
    [psoriasis, 'Non ha febbre, psoriasi volgare, diabete.'],
    [{ ...allergy, quote: 'allergico alla penicillina' }, 'Vive con il marito, allergico alla penicillina.'],
    [psoriasis, 'Indenne da psoriasi volgare.'],
    [psoriasis, 'Anamnesi familiare: padre cardiopatico. Psoriasi volgare.'],
    [allergy, 'La madre è allergica alla penicillina. La paziente è allergica alla penicillina.'],
    [psoriasis, 'Non ha diabete mellito\npsoriasi volgare'],
    [therapy, 'Prende ramipril 5 mg al mattino, niente affatto.'],
    [exemption, 'Esenzione 013 scaduta a novembre.'],
    [allergy, 'È allergica alla penicillina. Anzi, è la figlia.'],
    [allergyNoun, 'Allergia alla penicillina\nNo'],
] as const) test('il passaggio non basta per applicare ' + line, async () => {
    const { review, itemId, deferred } = await inspect(proposal, [line]);
    assert.equal(deferred, true);
    assert.equal(await prepareAgentItemDecision(review, itemId, 'keep', signal), null);
});

for (const line of ['Prende ramipril 5 mg al mattino, lo sostituisco con losartan.', 'Prende ramipril 5 mg al mattino, lo tolgo.',
    'Prende ramipril 5 mg al mattino. Non lo prende più.', 'Prende ramipril 5 mg al mattino al posto di losartan.',
    'Prende ramipril 5 mg al mattino. Sospeso ieri.', 'Sospendo amlodipina e continua ramipril 5 mg al mattino.',
    'Sospendo amlodipina per edemi e continua ramipril 5 mg al mattino, se la pressione sale ci risentiamo.']) test('lo stato va scelto una volta: ' + line, async () => {
    const proposal = line.startsWith('Sospendo') ? { ...therapy, quote: 'continua ramipril 5 mg al mattino' } : therapy;
    const { review, itemId, deferred, messages } = await inspect(proposal, [line]);
    assert.equal(deferred, true);
    assert.deepEqual(review.itemNeeds.get(itemId), ['status']);
    assert.deepEqual(messages, [status(line)]);
    assert.equal(await prepareAgentItemDecision(review, itemId, 'keep', signal), null);
    assert.equal((await prepareAgentItemDecision(review, itemId, 'keep', signal, { status: 'unverified' }))?.decision, 'keep');
});

const headings = 'Anamnesi familiare: padre iperteso. Patologie: psoriasi volgare. Terapia: prende ramipril 5 mg al mattino. Allergie: allergica alla penicillina.';
for (const [proposal, speech] of [
    [psoriasis, headings], [therapy, headings], [allergy, headings],
    [therapy, 'Familiari: figlia presente. Terapia: prende ramipril 5 mg al mattino.'],
    [therapy, 'Negativo: torace. Terapia: prende ramipril 5 mg al mattino.'],
    ...['Accompagnato dalla moglie', 'Vive con la figlia', 'Ha due figli', 'Presente la figlia', 'ANAMNESI FAMILIARE\nPadre cardiopatico\nANAMNESI PATOLOGICA'].map(line => [psoriasis, line + '\nPsoriasi volgare'] as const),
] as const) test('la frase ha un suo soggetto: ' + proposal.kind + ' ' + speech, async () => {
    const { messages, deferred } = await inspect(proposal, [speech]);
    assert.deepEqual(messages, []);
    assert.equal(deferred, false);
});

test('le righe del dettato restano distinte e il titolo della frase prima non si mostra', async () => {
    const { messages } = await inspect(allergy, ['Torace: libero. La madre\nAllergica alla penicillina.']);
    assert.deepEqual(messages, [subject('La madre / Allergica alla penicillina.')]);
    const withdrawn = await inspect(allergyNoun, ['Allergia alla penicillina\nNo']);
    assert.deepEqual(withdrawn.messages, [denied('Allergia alla penicillina / No')]);
});

test('la conferma del soggetto non supera un elenco illeggibile o una voce già presente', async () => {
    for (const allergies of ['ENC:illeggibile', [{ substance: 'penicillina' }]]) {
        const { review, itemId } = await inspect(allergy, ['La madre allergica alla penicillina.'], { patients: [Object.assign({ ...patient }, { allergies })] });
        assert.equal(review.attributable?.has(itemId), false);
        assert.equal(await prepareAgentItemDecision(review, itemId, 'correct', signal, attribution), null);
    }
});

test('restano da scegliere il codice e la provenienza del sospetto', async () => {
    const { review, itemId } = await inspect({ ...diagnosis, values: { ...diagnosis.values, proposedCode: 'BA00' } }, ['La madre ha una sospetta psoriasi volgare sintetica.']);
    assert.ok(review.candidates?.has(itemId));
    const confirm = (choices: Record<string, string>) => prepareAgentItemDecision(review, itemId, 'correct', signal, { ...attribution, ...choices });
    assert.equal(await confirm({ attestation: 'reported' }), null);
    assert.equal(await confirm({ code: '', system: '' }), null);
    assert.equal(await confirm({ code: 'ZZ', system: 'ICD-11', attestation: 'reported' }), null);
    assert.equal((await confirm({ code: '', system: '', attestation: 'reported' }))?.decision, 'correct');
});
