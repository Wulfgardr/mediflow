import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { agentCassetteFixture } from './test-fixtures/agent-cassette';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { AGENT_OPERATIONS } from './agent-mandate-contract';
import type { AgentItemKind } from './agent-cassette-crypto';
import { db, type Patient } from './db';
import { prepareTranscript, reviewVisitFact } from './visit-spoken-context';
import { agentVisitAwaitsReview, clearVisitItems, inspectAgentVisit, prepareAgentApplication, prepareAgentItemDecision, type AgentVisitReview } from './agent-visit-review';

const cf = demoIdentifier(7), signal = new AbortController().signal;
const patient: Patient = { id: 'synthetic-' + cf, taxCode: cf, firstName: 'Persona', lastName: 'Sintetica',
    address: '', phone: '', updatedAt: new Date(), createdAt: new Date(), version: 1 };
const subject = (shown: string) => `Nel dettato: «${shown}» Controlla a chi si riferisce.`;
const denied = (shown: string) => `Nel dettato c’è una negazione: «${shown}» Controlla se riguarda questa voce.`;
const both = (shown: string) => `Nel dettato c’è una negazione: «${shown}» Controlla a chi si riferisce.`;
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

const noteBody = 'Nella nota: «S: Visita sintetica di controllo. O: Condizioni stabili. A: Quadro invariato. P: Ricontrollo.»';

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
    const review = await inspectAgentVisit({ ...row, appliedItemIds: decided ? transcriptIds : [], ...decided && { recipientIds: [patient.id] } }, patients, null, signal,
        async value => ({ text: new TextDecoder().decode(value), beyondText: false }), patients.length ? undefined : 'ambulatorio-sintetico');
    assert.deepEqual(review.blockers, []);
    return { review, itemId, messages: [...review.itemBlockers.get(itemId) ?? [], review.statusMessages?.get(itemId)].filter((value): value is string => Boolean(value)), deferred: clearVisitItems(review).deferredItemIds.includes(itemId) };
}

for (const [transcript, proposal, message, shown = transcript.replace(/(?<=\.\.\.)[\r\n]+/gu, ' ').replace(/[\r\n]+/gu, ' / ')] of [
    ['La moglie allergica alla penicillina.', allergy, subject],
    ['La moglie è… allergica alla penicillina.', allergy, subject],
    ['La moglie è...\nallergica alla penicillina.', allergy, subject],
    ['Da un mese non… prende ramipril 5 mg al mattino.', therapy, denied],
    ['Oggi la moglie è\n\nallergica alla penicillina.', allergy, subject],
    ['Oggi la moglie è\rallergica alla penicillina.', allergy, subject],
    ['La moglie, 72 anni:\nallergica alla penicillina.', allergy, subject],
    ['La moglie sta bene;\nprende ramipril 5 mg al mattino.', therapy, subject],
    ['Anamnesi familiare:\n\npsoriasi volgare sintetica', diagnosis, subject],
    ['Anamnesi familiare:\ndiabete mellito.\npsoriasi volgare sintetica.', diagnosis, subject, 'Anamnesi familiare: / diabete mellito. psoriasi volgare sintetica.'],
    ['La paziente non è, che lei sappia, allergica alla penicillina.', allergy, denied],
    ['Non ha ipertensione, psoriasi volgare sintetica, cardiopatia.', diagnosis, denied],
    ['Non ha psoriasi volgare sintetica, prende ramipril.', diagnosis, denied],
    ['È allergica alla penicillina, non ha allergie note.', allergy, denied],
    ['Prende ramipril 5 mg al mattino, non lo tollera.', therapy, denied],
    ['Prende ramipril 5 mg al mattino, non ha mai iniziato.', therapy, denied],
    ['Prende ramipril 5 mg al mattino, non ha continuato.', therapy, denied],
    ['La moglie non ha febbre, prende ramipril 5 mg al mattino.', therapy, subject],
    ['La moglie prende ramipril 5 mg al mattino.', therapy, subject],
    ['Oggi la moglie è\r\nallergica alla penicillina.', allergy, subject],
    ['Da un mese non prende ramipril 5 mg al mattino.', therapy, denied],
    ['Dovrebbe dire se prende ramipril 5 mg al mattino.', therapy, status],
    ['Il padre aveva psoriasi volgare sintetica.', diagnosis, subject],
    ['La sorella ha psoriasi volgare sintetica, la paziente no.', diagnosis, both],
    ['Anamnesi familiare:\npsoriasi volgare sintetica', diagnosis, subject],
    ['Il marito porta LOINC 2345-7. Glucosio 100 mg/dL di ieri.',
        { kind: 'observation', values: { code: '2345-7', display: 'Glucosio', value: '100', unit: 'mg/dL', unitCode: 'mg/dL' }, quote: 'LOINC 2345-7. Glucosio 100 mg/dL' }, subject],
    ['La moglie ha esenzione 013 da anni.', { kind: 'exemption', values: { code: '013' }, quote: 'esenzione 013 da anni' }, subject],
] as const) test('la citazione isolata si rilegge nel dettato: ' + transcript, async () => {
    const { review, itemId, messages, deferred } = await inspect(proposal, [transcript]);
    const expected = [message(shown)];
    if (/mattino, non /u.test(transcript)) expected.push(status(shown));
    assert.deepEqual(messages, expected);
    if (message === denied && review.attributable?.has(itemId)) assert.equal(review.attributable.get(itemId), 'È confermata');
    assert.equal(review.excluded?.has(itemId), false);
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
    [allergy, 'La moglie Qaxx', 'Allergica alla penicillina.'],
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
    [therapy, 'La figlia riferisce che prende ramipril 5 mg al mattino.'],
    [therapy, 'Lo accompagna la figlia, il paziente prende ramipril 5 mg al mattino.'],
    [therapy, 'La moglie conferma che il paziente prende ramipril 5 mg al mattino.'],
    [allergyNoun, 'Alla visita col marito la paziente riferisce allergia alla penicillina.'],
    [therapy, 'Prende ramipril 5 mg al mattino. Non fuma.'],
    [therapy, 'Prende ramipril 5 mg al mattino. Sospesa la metformina.'],
    [allergyNoun, 'Riferisce allergia alla penicillina, nega altre allergie.'],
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
    const middle = 'Storia clinica '.repeat(30) + 'la madre dice che anche lei prende ramipril 5 mg al mattino ' + 'secondo il racconto '.repeat(30);
    assert.match((await inspect(therapy, [middle])).messages[0] ?? '', /«… .*la madre dice che anche lei prende ramipril 5 mg al mattino .*…»/u);
});

test('due date documento restano ambigue anche fuori dal secolo', () => {
    const quote = 'LOINC 2345-7. Glucosio 100 mg/dL', values = { code: '2345-7', display: 'Glucosio', value: '100', unit: 'mg/dL', unitCode: 'mg/dL' };
    const read = (dates: string) => reviewVisitFact('observation', values, `Paziente CF ${cf}\n${dates}\n${quote}`, quote, 'referto.pdf')?.values.observedAt;
    assert.equal(read('Data referto: 12/12/2026'), '2026-12-12');
    for (const year of ['1026', '2206']) assert.equal(read(`Data referto: 12/12/2026\nData prelievo: 12/12/${year}`), '');
});

function computing(run: () => void) {
    const start = process.cpuUsage();
    run();
    const { user, system } = process.cpuUsage(start);
    return (user + system) / 1000;
}

function quickest(limit: number, run: () => void) {
    const times: number[] = [];
    do times.push(computing(run)); while (Math.min(...times) >= limit && times.length < 3);
    return Math.min(...times);
}

function assertProportional(label: string, whole: () => void, quarter: () => void, single?: () => void) {
    let wholeTime = Infinity, quarterTime = Infinity, singleTime = Infinity;
    const proportional = () => wholeTime < Math.min(6 * quarterTime, 16 * singleTime) + 5;
    const start = performance.now();
    for (let round = 0; round < 5 && !proportional() && performance.now() - start < 30000; round++) {
        wholeTime = Math.min(wholeTime, computing(whole));
        quarterTime = Math.min(quarterTime, computing(quarter));
        if (single) singleTime = Math.min(singleTime, computing(single));
    }
    assert.ok(proportional(), `${label}: ${wholeTime}, un quarto del testo ${quarterTime}, una citazione ${singleTime}`);
}

test('spazi consecutivi e citazioni ripetute si rileggono in tempo proporzionale', () => {
    for (const fragment of [' ', therapy.quote + ', ', therapy.quote + '. ', 'non ha febbre, ']) {
        const reading = (length: number, times: number) => {
            const speech = fragment.repeat(Math.floor((length - therapy.quote.length) / fragment.length)) + therapy.quote;
            return () => {
                const read = prepareTranscript([speech]);
                for (let i = 0; i < times; i++) assert.deepEqual(reviewVisitFact('therapy', therapy.values, notePdf(therapy.quote), therapy.quote, 'nota-visita.pdf', read)?.reviewBlockers, []);
            };
        };
        assertProportional(fragment, reading(120000, 40), reading(30000, 40), reading(120000, 1));
    }
});

test('un dettato pulito non toglie il blocco trovato nella nota', async () => {
    for (const [proposal, line, clean, excluded] of [
        [allergy, 'La moglie è allergica alla penicillina.', 'La paziente è allergica alla penicillina.', true],
        [therapy, 'Non prende ramipril 5 mg al mattino.', 'La paziente prende ramipril 5 mg al mattino.', false],
    ] as const) {
        const pdf = notePdf(line), alone = await inspect(proposal, [], { pdf }), heard = await inspect(proposal, [clean], { pdf });
        assert.ok(alone.messages.length);
        assert.deepEqual(heard.messages, excluded ? [...alone.messages.filter(message => message !== noteBody), `Nel dettato: «${clean}»`] : alone.messages);
        assert.equal(alone.review.excluded?.has(alone.itemId), excluded);
        assert.equal(heard.review.excluded?.has(heard.itemId), false);
        assert.equal(heard.review.attributable?.get(heard.itemId), excluded ? 'È del paziente' : undefined);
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
    const fact = reviewVisitFact('diagnosis', diagnosis.values, notePdf(diagnosis.quote), diagnosis.quote, 'nota-visita.pdf', [speech]);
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
    assert.deepEqual(messages, [subject(transcripts.join(' ').replace('\n', ' '))]);
    assert.equal(review.excluded?.has(itemId), false);
});

test('la trascrizione già registrata continua a valere per le voci in attesa', async () => {
    const { messages } = await inspect(allergy, ['La moglie allergica alla penicillina.'], { decided: true });
    assert.deepEqual(messages, [subject('La moglie allergica alla penicillina.')]);
});

for (const fileName of ['nota-visita.pdf', 'trascrizione-visita.pdf']) test('una citazione assente dal dettato non è verificabile: ' + fileName, async () => {
    const { messages, deferred } = await inspect(allergy, ['Visita sintetica senza altri riferimenti.'], { fileName });
    assert.deepEqual(messages, [unheard, 'Nel dettato: «Visita sintetica senza altri riferimenti.»']);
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
    const read = async (sign: string, transcripts: string[]) => (await inspect({ ...allergy, quote: quote(sign) }, transcripts)).messages.filter(message => message !== noteBody);
    const original = `«${quote(spoken)}.»`, messages = await read(written, [quote(spoken) + '.']);
    assert.deepEqual(messages.filter(message => !message.includes(original)), await read(written, []));
    if ('✗✘'.includes(spoken)) assert.ok(messages.some(message => message.includes(original)));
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
async function assertNoGesture(review: AgentVisitReview, itemId: string, message?: string) {
    assert.equal(review.attributable?.has(itemId) ?? false, false, message);
    for (const change of [attribution, { ...attribution, status: 'active' }]) assert.equal(await prepareAgentItemDecision(review, itemId, 'correct', signal, change), null, message);
}
for (const proposal of [allergyNoun, diagnosis]) test('È del paziente vale solo per la singola ' + proposal.kind, async () => {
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
        if (item.kind === 'allergy') assert.deepEqual(await db.openLocalDraft(item.values.allergies!), [{ id: itemId, substance: 'penicillina', attestation: { status: 'reported' } }]);
        if (item.kind === 'diagnosis') assert.match(JSON.stringify(await db.openLocalDraft(item.values.diagnoses!)), /"status":"reported"/u);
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
    await assertNoGesture(review, itemId);
    const decision = await prepareAgentItemDecision(review, itemId, 'correct', signal, { status: 'active', dosage: '2,5 mg' });
    assert.ok(decision?.decision === 'correct' && decision.item.kind === 'therapy');
    assert.equal(decision.item.values.dosage, '2,5 mg');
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

test('le righe del dettato restano distinte e la frase prima si legge', async () => {
    const { messages } = await inspect(allergy, ['Torace: libero. La madre\nAllergica alla penicillina.']);
    assert.deepEqual(messages, [subject('Torace: libero. La madre / Allergica alla penicillina.')]);
    const withdrawn = await inspect(allergyNoun, ['Allergia alla penicillina\nNo']);
    assert.deepEqual(withdrawn.messages, [denied('Allergia alla penicillina / No')]);
});

test('la conferma del soggetto non supera un elenco illeggibile o una voce già presente', async () => {
    for (const allergies of ['ENC:illeggibile', [{ substance: 'penicillina', reaction: 'orticaria' }], [{ substance: 'penicillina' }]]) {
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

for (const [proposal, line] of [
    [therapy, 'Non prende più la cardioaspirina, prende ramipril 5 mg al mattino.'],
    [allergyNoun, 'Non ha portato i referti ma riferisce allergia alla penicillina.'],
    [therapy, 'Nessuna caduta recente, prende ramipril 5 mg al mattino.'],
    [therapy, 'La moglie, che il paziente assiste, prende ramipril 5 mg al mattino.'],
    [therapy, 'La moglie dice che il paziente sta bene, lei prende ramipril 5 mg al mattino.'],
    [therapy, 'La moglie dice che il paziente dorme e lei prende ramipril 5 mg al mattino.'],
    [allergyNoun, 'Non ha portato i referti ma riferisce che l’allergia alla penicillina è superata.'],
    [psoriasis, 'Motivo: controllo. Padre: infarto. Psoriasi volgare.'],
    [psoriasis, 'Il paziente ha una madre con psoriasi volgare.'],
    [psoriasis, 'La madre dice che il paziente ha la sua psoriasi volgare.'],
    [psoriasis, 'La moglie dice che il paziente ha la propria psoriasi volgare.'],
    [psoriasis, 'La figlia riferisce che il paziente ha anche lei psoriasi volgare.'],
    [therapy, 'Rifiuta la cura\nPrende ramipril 5 mg al mattino.'],
    [allergyNoun, 'Nessuna reazione alle prove\nAllergia alla penicillina'],
    ...['riferisce', 'dice', 'porta'].map(v => [psoriasis, 'Anamnesi familiare: la paziente ' + v + ' psoriasi volgare.'] as const),
    ...['Patologie escluse:', 'Nega:', 'Il cardiologo ritiene che sia da escludere', 'Senza segni clinici', 'Mai riscontrata', 'Mica vero', 'Smentita ieri dal cardiologo', 'Esclusa dal cardiologo'].map(part => [psoriasis, part + '\nPsoriasi volgare'] as const),
    ...['Niente', 'Nulla'].map(part => [allergyNoun, part + ' allergia alla penicillina.'] as const),
    ...["L'allergologo l'ha esclusa", 'È stata esclusa', 'I test sono negativi', 'Non risulta', 'Il paziente nega', 'Era un errore', 'Cioè no', 'Come non detto', 'La sorella, non lei', "Ce l'ha la figlia", 'È della moglie', 'Il padre', 'Non confermata', 'È falso', 'Per niente', 'Test negativi', 'Del figlio', 'Lo nega'].map(part => [allergyNoun, 'Allergia alla penicillina. ' + part + '.'] as const),
] as const) test('il medico deve confermare: ' + line, async () => {
    const { review, itemId, messages, deferred } = await inspect(proposal, [line]);
    const { kind } = proposal, protectedKind = kind === 'therapy' || kind === 'exemption';
    assert.ok(messages.length);
    assert.equal(deferred, true);
    if (protectedKind) await assertNoGesture(review, itemId);
    else assert.ok(await prepareAgentItemDecision(review, itemId, 'correct', signal, { ...attribution, attestation: 'to_verify' }));
    if (kind === 'therapy') assert.ok(await prepareAgentItemDecision(review, itemId, 'correct', signal, { dosage: '10 mg al mattino', status: 'active' }));
});

for (const tail of ['. Lo sospendo', '. Tolto', '. Lo togliamo per la tosse', '. Da oggi stop', ". L'ha smesso", '. Sospendo ramipril e inizio losartan 50', '. Il cardiologo lo ha tolto', '. Ha smesso', '. Va sospeso', '. Passo a losartan', '. Smesso ieri', '. Interrotto ieri', '. Non più', ', lo togliamo', ', passiamo a losartan', ', lo cambio con losartan', ', anzi 10 mg', ', sostituito con losartan', ', tolto ieri', '. Mi correggo, 10 mg']) {
    test('la rettifica richiede lo stato: ' + tail, async () => {
        const { review, itemId, deferred } = await inspect(therapy, ['Prende ramipril 5 mg al mattino' + tail + '.']);
        assert.equal(deferred, true);
        assert.deepEqual(review.itemNeeds.get(itemId), ['status']);
    });
}
for (const prefix of ['Era in terapia con', 'È stato in terapia con', 'Fino a ottobre prendeva', 'Prende losartan invece di', 'Prende losartan al posto di']) test('terapia passata: ' + prefix, async () => {
    const quote = prefix + ' ramipril 5 mg al mattino';
    const { review, itemId } = await inspect({ ...therapy, quote }, [quote]);
    assert.deepEqual(review.itemNeeds.get(itemId), ['status']);
});

for (const line of ['Esenzione 013. Scaduta.', 'Aveva esenzione 013.', "Ha perso l'esenzione 013.", 'Esenzione 013 decaduta.', 'Esenzione 013. Revocata.', "L'esenzione 013 è stata tolta."]) test('esenzione da verificare: ' + line, async () => {
    const { messages, deferred } = await inspect(exemption, [line]);
    assert.equal(deferred, true);
    assert.equal(messages.join('').split('013').length, 2);
});

test('titoli e citazioni distinte nella nota e nel dettato', async () => {
    for (const line of ['Psoriasi volgare. Anamnesi familiare: padre iperteso.', 'Anamnesi familiare: infarto. Patologie: diabete. Psoriasi volgare.']) {
        const result = await inspect(psoriasis, [line], { pdf: notePdf(line) });
        assert.equal(result.deferred, true);
        assert.equal(result.review.attributable?.get(result.itemId), 'È del paziente');
        assert.equal(result.review.excluded?.has(result.itemId), false);
    }
    assert.deepEqual((await inspect(psoriasis, [], { pdf: notePdf('Non prende più il torasemide\nPsoriasi volgare') })).messages, []);
    for (const word of ['rinnovata', 'riconosciuta', 'rilasciata', 'ottenuta', 'non ancora scaduta']) assert.deepEqual((await inspect(exemption, ['Esenzione 013 ' + word])).messages, []);
    assert.deepEqual((await inspect(therapy, [], { pdf: notePdf(therapy.quote + '\nNon ha diabete') })).messages, []);
    const line = 'la moglie prende ramipril 5 mg al mattino e il paziente prende ramipril 5 mg al mattino.';
    const pdf = 'Codice fiscale paziente: ' + cf + '\nData visita: 2026-12-12\n\n' + line.replace('al mattino', 'al\nmattino');
    assert.deepEqual((await inspect(therapy, [line], { pdf, fileName: 'trascrizione-visita.pdf' })).messages, [subject(line)]);
    const quote = 'ALLERGIE Sulfamidici';
    assert.deepEqual((await inspect({ ...allergy, quote, values: { substance: 'Sulfamidici' } }, [], { pdf: notePdf(quote.replace(' ', '\n')) })).messages, []);
});

test('conferma dalla nota solo per citazioni presenti e voci ammesse', async () => {
    for (const proposal of [allergy, exemption]) {
        const { review, itemId } = await inspect(proposal, ['Controllo']);
        assert.equal(Boolean(await prepareAgentItemDecision(review, itemId, 'correct', signal, attribution)), proposal === allergy);
        const missing = await inspect(proposal, [proposal.quote], { pdf: notePdf('Controllo') });
        assert.equal(missing.review.attributable?.has(missing.itemId), false);
        const document = await inspect(proposal, ['La madre ' + proposal.quote], { fileName: 'referto.pdf' });
        assert.equal(document.review.attributable?.has(document.itemId), false);
    }
    const glucose: Proposal = { kind: 'observation', quote: 'Glicemia 180 mg/dL', values: { display: 'Glicemia', value: '180', unit: 'mg/dL' } };
    const result = await inspect(glucose, ['Glicemia 180 mg/dL, anzi 130.']);
    assert.equal(result.deferred, true);
    assert.ok(result.messages.some(message => message.includes('anzi 130')));
    assert.equal(result.review.attributable?.has(result.itemId), false);
});

test('si può confermare il codice del documento, mai una coppia estranea', async () => {
    const proposal = { ...diagnosis, quote: 'ipertensione arteriosa ICD-9 401.9', values: { description: 'ipertensione arteriosa', code: '401.9', system: 'ICD-9', proposedCode: 'BA00' } };
    const { review, itemId } = await inspect(proposal, ['La madre ha ' + proposal.quote + '.']);
    assert.ok(review.candidates?.has(itemId));
    const confirm = (system: string) => prepareAgentItemDecision(review, itemId, 'correct', signal, { ...attribution, code: '401.9', system });
    assert.equal(await confirm('ICD-10'), null);
    const confirmed = await confirm('ICD-9');
    assert.ok(confirmed?.decision === 'correct' && confirmed.item.kind === 'diagnosis');
    const stored = await db.openLocalDraft(confirmed.item.values.diagnoses!);
    assert.ok(Array.isArray(stored) && stored.some(entry => entry.code === '401.9' && entry.system === 'ICD-9'));
});

test('nessuna conferma globale, con terapia esistente o senza data obbligatoria', async () => {
    const { review, itemId } = await inspect(therapy, ['La moglie prende ramipril 5 mg al mattino.']);
    assert.ok(clearVisitItems(review, {}, { [itemId]: attribution }).deferredItemIds.includes(itemId));
    const therapyRows = [{ id: 'esistente', drugName: 'ramipril', dosage: '2 mg', status: 'active', version: 1 }];
    assert.equal(await prepareAgentItemDecision({ ...review, therapyRows }, itemId, 'correct', signal, attribution), null);
    const other = await inspect(dose, ['La moglie assume ramipril 5 mg al mattino.']);
    assert.equal(await prepareAgentItemDecision(other.review, other.itemId, 'correct', signal, { ...attribution, status: 'suspended' }), null);
});

test('quaranta citazioni distinte in centoventimila caratteri', () => {
    const quotes = Array.from({ length: 40 }, (_, index) => 'prende ramipril ' + (index + 1) + ' mg al mattino');
    for (const fragment of ['Sta bene e dorme bene. ', 'Sta bene e dorme bene\n', 'sta bene e dorme bene ', 'non ', 'nega ', 'a: ', 'non ha febbre, ']) {
        const denying = fragment === 'non ' || fragment === 'nega ';
        const reading = (length: number, cited: string[]) => {
            const tail = quotes.join(', '), speech = fragment.repeat(Math.floor((length - tail.length) / fragment.length)) + tail;
            return () => {
                const read = prepareTranscript([speech]);
                for (const quote of cited) {
                    const result = reviewVisitFact('therapy', { ...therapy.values, dosage: quote.slice(16) }, notePdf(quote), quote, 'nota-visita.pdf', read);
                    assert.ok(result && !result.reviewBlockers.includes(unheard));
                    if (denying) assert.ok(result.reviewBlockers.length);
                }
            };
        };
        assertProportional(fragment, reading(120000, quotes), reading(30000, quotes), denying ? undefined : reading(120000, quotes.slice(0, 1)));
    }
});

for (const tail of [', lo tolgo', ', anzi 10 mg', ', lo sostituisco con losartan']) test('terapia rettificata anche nella citazione intera: ' + tail, async () => {
    const quote = therapy.quote + tail;
    const { review, itemId } = await inspect({ ...therapy, quote }, [quote + '.']);
    assert.deepEqual(review.itemNeeds.get(itemId), ['status']);
});

test('dettagli diversi o esenzione presente impediscono di attribuire la voce', async () => {
    const stored = { ...patient, allergies: [{ id: 'nota', substance: 'penicillina', reaction: 'orticaria' }], exemptions: ['013'] };
    const reaction = { ...allergy, quote: 'allergica alla penicillina con eritema', values: { ...allergy.values, reaction: 'eritema' } };
    for (const proposal of [reaction, exemption]) {
        const { review, itemId } = await inspect(proposal, ['La madre è ' + proposal.quote], { patients: [stored] });
        assert.equal(review.inRecordItemIds.includes(itemId), proposal === exemption);
        assert.equal(review.attributable?.has(itemId), false);
        assert.equal(await prepareAgentItemDecision(review, itemId, 'correct', signal, attribution), null);
    }
});

test('anche «non ancora scaduta» conserva la negazione rilevata sulla fonte', async () => {
    const quote = 'Esenzione 013 non ancora scaduta';
    const { review, itemId, deferred } = await inspect({ ...exemption, quote }, [quote + '.']);
    assert.equal(deferred, true);
    assert.equal(review.attributable?.has(itemId) ?? false, false);
});

for (const heading of ['ANAMNESI FAMILIARE', 'Anamnesi familiare', 'Niente:', 'Nulla:']) test('il titolo governa il seguito della lista: ' + heading, async () => {
    const line = heading + '\nInfarto\nPsoriasi volgare';
    for (const fileName of ['nota-visita.pdf', 'trascrizione-visita.pdf']) {
        const result = await inspect(psoriasis, [line], { fileName, pdf: fileName === 'nota-visita.pdf' ? notePdf(psoriasis.quote) : 'Codice fiscale paziente: ' + cf + '\nData visita: 2026-12-12\n\n' + line });
        assert.equal(result.deferred, true, fileName);
        assert.ok(result.messages.some(message => message.includes(heading) && message.includes('Psoriasi volgare')));
    }
});

const diabetes: Proposal = { kind: 'diagnosis', values: { description: 'diabete mellito' }, quote: 'diabete mellito' };
for (const [proposal, line] of [
    [diabetes, 'Anamnesi familiare:\nBPCO\nDiabete mellito'],
    [diabetes, 'Patologie escluse:\nBPCO\nDiabete mellito'],
    [diabetes, 'Nega:\nDIABETE MELLITO'],
    [therapy, 'Terapie sospese:\nLASIX\nPrende ramipril 5 mg al mattino'],
    [diabetes, 'Patologie escluse: embolia polmonare. Metodica: angiotomografia. Diabete mellito.'],
    [diabetes, 'Patologie escluse dal dr. Zsample: angina. Diabete mellito.'],
    [therapy, 'Terapia della moglie:\nPrende bisoprololo 2,5 mg.\nPrende ramipril 5 mg al mattino.'],
    [allergyNoun, 'Allergie della figlia:\n1. Lattice\n2. Allergia alla penicillina'],
    [diabetes, 'Madre:\nInfarto.\nDiabete mellito.'],
    [diabetes, 'Anamnesi familiare: la paziente ha riferito diabete mellito.'],
    [diabetes, 'La madre, che il paziente segue per diabete mellito, sta bene.'],
    [allergyNoun, 'Moglie: ipertesa. Allergie: allergia alla penicillina.'],
    [{ ...therapy, quote: therapy.quote + '. Non più.' }, therapy.quote + '. Non più.'],
    [{ ...exemption, quote: 'Esenzione 013. Non attiva' }, 'Esenzione 013. Non attiva'],
    [{ kind: 'observation', values: { code: '2345-7', display: 'Glucosio', value: '180', unit: 'mg/dL', unitCode: 'mg/dL' }, quote: 'LOINC 2345-7. Glucosio 180 mg/dL non confermato' }, 'LOINC 2345-7. Glucosio 180 mg/dL non confermato'],
] as const) test('la nota mantiene il fermo della fonte: ' + line, async () => {
    const { review, itemId, deferred } = await inspect(proposal, [], { pdf: notePdf(line) });
    assert.equal(deferred, true);
    assert.equal(await prepareAgentItemDecision(review, itemId, 'keep', signal), null);
    assert.equal(review.attributable?.has(itemId), ['diagnosis', 'allergy'].includes(proposal.kind));
});

for (const who of ['La figlia riferisce', 'Secondo la figlia,', 'La moglie dice che la paziente ha']) test('il familiare racconta: ' + who, () => {
    const quote = who + ' Fibrillazione atriale nota.';
    const fact = reviewVisitFact('diagnosis', { description: 'Fibrillazione atriale' }, notePdf(quote), quote, 'nota-visita.pdf', [quote]);
    assert.deepEqual(fact?.messages, []);
    assert.deepEqual(fact?.attestation, { status: 'reported', by: 'caregiver' });
});

test('la negazione nella prestazione non ammette la conferma della persona', () => {
    const quote = 'Visita cardiologica non necessaria';
    const fact = reviewVisitFact('service_prescription', { serviceName: 'Visita cardiologica' }, notePdf(quote), quote, 'nota-visita.pdf', [quote]);
    assert.ok(fact?.messages.length);
    assert.ok(!fact.attribution);
});

test('la conferma non sblocca un valore assente quando la fonte nomina un familiare', () => {
    const quote = 'La madre è allergica alla penicillina.';
    const fact = reviewVisitFact('allergy', { substance: 'lattice' }, notePdf(quote), quote, 'nota-visita.pdf');
    assert.ok(fact && fact.messages.includes('Controlla sostanza, reazione e gravità nella fonte.'));
    assert.ok(!fact.attribution);
});

for (const [description, line] of [
    ['trombosi venosa profonda', 'Patologie escluse: embolia polmonare. Metodica: angiotomografia. Trombosi venosa profonda.'],
    ['ipertensione arteriosa', 'Patologie escluse dal dr. Zsample: angina. Ipertensione arteriosa.'],
] as const) test('il titolo di esclusione conserva il gesto dopo la punteggiatura: ' + line, async () => {
    const { review, itemId, deferred } = await inspect({ kind: 'diagnosis', values: { description }, quote: description }, [], { pdf: notePdf(line) });
    assert.equal(deferred, true);
    assert.equal(review.attributable?.get(itemId), 'È confermata');
});

for (const line of ['Ha esenzione 013 per diabete mellito.', 'Esenzione 013 per reddito.', 'Ha esenzione 013 per artrite reumatoide.', 'Ha esenzione 013 per epatite cronica.',
    'Ha esenzione 013 per infarto pregresso.', 'Ha esenzione 013 da questo mese.', 'Esenzione 013 confermata.', 'Ha esenzione 013 valida e illimitata.', 'Paziente con diabete mellito, esenzione 013.']) test('esenzione in corso: ' + line, async () => {
    for (const fileName of ['nota-visita.pdf', 'trascrizione-visita.pdf']) {
        const pdf = fileName === 'nota-visita.pdf' ? notePdf(exemption.quote) : notePdf(line);
        const { review, itemId, messages } = await inspect(exemption, [line], { fileName, pdf });
        assert.deepEqual(messages, []);
        assert.equal((await prepareAgentItemDecision(review, itemId, 'keep', signal))?.decision, 'keep');
    }
});


test('il motivo del fermo nomina la persona quando nella frase non c’è una negazione', async () => {
    const drug = (drugName: string, dosage: string, quote: string): Proposal => ({ kind: 'therapy', values: { drugName, dosage, status: 'active' }, quote });
    for (const [proposal, line] of [[drug('lorazepam', '1 mg la sera', 'prende lorazepam 1 mg la sera'), 'Prende lorazepam 1 mg la sera, glielo dà la moglie.'],
        [exemption, 'Esenzione 013. Vive con il marito.']] as const) {
        const { review, itemId, messages } = await inspect(proposal, [line]);
        assert.deepEqual(messages, [subject(line)]);
        await assertNoGesture(review, itemId);
    }
});

test('la dose si confronta senza punteggiatura e con le unità scritte per esteso', async () => {
    for (const quote of ['prende ramipril 5 mg, al mattino', 'prende ramipril 5 milligrammi al mattino', 'prende ramipril 5mg al mattino'])
        assert.ok(!(await inspect({ ...therapy, quote }, [quote + '.'])).messages.includes('Controlla la dose nella fonte.'), quote);
    for (const quote of ['prende ramipril 5 microgrammi al mattino', 'prende ramipril 2,5 mg al mattino', 'prende ramipril 5 g al mattino'])
        assert.equal((await inspect({ ...therapy, quote }, [quote + '.'])).deferred, true, quote);
});

test('valori o stato diversi restano fermi senza gesto anche quando la fonte nomina un familiare', async () => {
    const cases: [Proposal, string][] = [
        [{ ...diagnosis, values: { description: 'cardiopatia ischemica' } }, 'La madre ha psoriasi volgare sintetica.'],
        [{ ...therapy, values: { ...therapy.values, dosage: '10 mg al mattino' } }, 'La moglie prende ramipril 5 mg al mattino.'],
        [{ ...exemption, values: { code: '048' } }, 'La madre ha esenzione 013.'],
        [diabetes, 'Terapie sospese:\nLa madre ha diabete mellito.'],
    ];
    for (const [proposal, line] of cases) {
        const { review, itemId } = await inspect(proposal, [line], { pdf: notePdf(line) });
        assert.equal(review.attributable?.has(itemId) ?? false, false, line);
        assert.equal(await prepareAgentItemDecision(review, itemId, 'correct', signal, attribution), null, line);
    }
});

test('un’ipotesi nel dettato chiede come registrare la diagnosi', async () => {
    const { review, itemId, deferred } = await inspect(diagnosis, ['Qualora avesse psoriasi volgare sintetica, inviare.']);
    assert.equal(review.attestations?.get(itemId)?.status, 'to_verify');
    assert.equal(deferred, true);
});

test('il dettato non riapre una voce di un familiare esclusa da un referto o dalla fonte', async () => {
    const quote = 'fibrillazione atriale nota';
    const relative: Proposal = { kind: 'diagnosis', values: { description: 'fibrillazione atriale' }, quote };
    const heard = ['Il paziente ha ' + quote + '.'];
    const report = await inspect(relative, heard, { fileName: 'referto.pdf', pdf: notePdf('Madre: ' + quote + '.') });
    const marked = await inspect({ ...relative, values: { ...relative.values, subject: 'familiare' } }, heard);
    for (const { review, itemId } of [report, marked]) assert.equal(review.excluded?.has(itemId), true);
});

const medicine = (drugName: string, dosage: string, quote: string): Proposal => ({ kind: 'therapy', values: { drugName, dosage, status: 'active' }, quote });
for (const [drugName, dosage, quote] of [
    ['lorazepam', '5 g', 'prende lorazepam 5 gocce'], ['lorazepam', '5 g', 'prende lorazepam 5gocce'],
    ['prednisone', '5 mg', 'prende prednisone 5mg/ml'], ['ramipril', '5 mg', 'prende ramipril 5 mg/2,5 mg'],
    ['ramipril', '2,5 mg', 'prende ramipril 5 mg/2,5 mg'], ['ramipril', '5 mg', 'prende ramipril 2,5 mg'],
    ['ramipril', '5 mg', 'prende ramipril 10 + 5 mg'], ['ramipril', '5 mg', 'prende ramipril 5 mg x 2'], ['ramipril', '5 mg', 'prende ramipril 15 mg'],
    ['lorazepam', '5 gocce', 'prende lorazepam 5 gocce'], ['ramipril', '5 mg/2,5 mg', 'prende ramipril 5 mg/2,5 mg'],
    ['ramipril', '5 mg', 'prende ramipril - 5 mg, 1/2 compressa'], ['ramipril', '5 mg', 'prende ramipril 5 mg–10 mg'], ['ramipril', '5 mg', 'prende ramipril 5 mg - 10 mg'], ['ramipril', '5 mg', 'prende ramipril 5 mg due volte al giorno'], ['vitamina B12', '5 mg', 'prende vitamina B12 5 mg'], ['ramipril', '5 mg', 'prende ramipril 5mg al mattino'], ['ramipril', '5 mg', 'prende ramipril 5mg'],
    ['ramipril', '5 mg', 'prende ramipril 5mg/die'], ['ramipril', '5 mg', 'prende ramipril 5 mg/dì'], ['ramipril', '5 mg', 'prende ramipril mezza compressa da 5 mg'], ['digossina', '0,125 mg', 'prende digossina 0,125 mg/24 ore'],
] as const) test('una terapia di un familiare non ha un gesto, qualunque dose riporti: ' + dosage + ' in ' + quote, async () => {
    const { review, itemId, messages, deferred } = await inspect(medicine(drugName, dosage, quote), ['La moglie ' + quote + '.']);
    assert.ok(messages.length);
    assert.equal(deferred, true);
    await assertNoGesture(review, itemId);
});

for (const [proposal, line] of [
    [therapy, 'Il paziente prende ramipril 5 mg al mattino, anzi, 10 mg.'], [therapy, 'La madre prende ramipril 5 mg al mattino, anzi, 10 mg.'],
    [therapy, 'Prende ramipril 5 mg al mattino. No, 10 mg.'], [therapy, 'Prende ramipril 5 mg al mattino. Mi correggo, dieci.'],
    [therapy, 'Prende ramipril 5 mg al mattino, aumento a 10 mg.'], [therapy, 'Prende ramipril 5 mg al mattino. Aumento a 10 mg.'], [therapy, 'Prende ramipril 5 mg al mattino. Riduco a 2,5 mg.'], [exemption, 'Esenzione 013, anzi 048.'], [exemption, 'Esenzione 013. Anzi 048.'],
] as const) test('un valore corretto a voce si riporta con Correggi: ' + line, async () => {
    const { review, itemId, messages, deferred } = await inspect(proposal, [line]);
    assert.equal(deferred, true);
    assert.ok(messages.includes('Nel dettato il valore viene corretto: quello proposto non è più valido.'));
    assert.equal(review.attributable?.has(itemId) ?? false, false);
    for (const change of [attribution, { ...attribution, status: 'active' }]) assert.equal(await prepareAgentItemDecision(review, itemId, 'correct', signal, change), null);
    assert.equal(await prepareAgentItemDecision(review, itemId, 'keep', signal, { status: 'active' }), null);
});

for (const line of ['Esenzione 013 scaduta il 31/12/2025.', 'Esenzione 013, scaduta nel 2025.', 'Esenzione 013. Scaduta nel 2025.', 'Esenzione 013, ormai revocata.', 'Esenzione 013 revocata.', 'Esenzione 013. È stata revocata.', 'Esenzione 013 per diabete, scaduta.', 'Esenzione 013 scaduta e non rinnovata.', 'Esenzione 013 scaduta, non è mai stata rinnovata.', 'La moglie ha esenzione 013 scaduta. Rinnovata la 048.', 'Esenzione 013 scaduta e rinnovata.', 'Esenzione 013. Scaduta e rinnovata.', "Ha perso l'esenzione 013."])
    test('un’esenzione finita non si conferma con un gesto: ' + line, async () => {
        const { review, itemId, messages, deferred } = await inspect(exemption, [line]);
        assert.equal(deferred, true);
        assert.ok(messages.some(message => message.startsWith('Verifica la scadenza: «')));
        assert.equal(review.attributable?.has(itemId) ?? false, false);
        for (const decision of ['keep', 'correct'] as const) assert.equal(await prepareAgentItemDecision(review, itemId, decision, signal, attribution), null);
    });

for (const line of ['Aveva esenzione 013.', 'Esenzione 013 scade a gennaio 2028.', 'Esenzione 013, scade a gennaio 2028.', 'Esenzione 013 valida fino al 31/12/2028.'])
    test('una scadenza da leggere ferma l’esenzione: ' + line, async () => {
        const { review, itemId, messages, deferred } = await inspect(exemption, [line]);
        assert.equal(deferred, true);
        assert.deepEqual(messages, [`Verifica la scadenza: «${line}»`]);
        await assertNoGesture(review, itemId);
    });

test('la persona nominata dopo la terapia resta un dubbio anche quando manca lo stato', async () => {
    const { messages, review, itemId } = await inspect(therapy, ['Prende ramipril 5 mg al mattino. La moglie, non lui.']);
    assert.ok(messages.some(message => message.includes('La moglie, non lui.')));
    assert.equal(await prepareAgentItemDecision(review, itemId, 'keep', signal, { status: 'active' }), null);
});

test('l’estratto lungo conserva la negazione lontana dalla voce', async () => {
    const line = 'Non risulta, secondo quanto emerso ' + 'dal colloquio odierno con il curante e dalla lettura dei documenti portati in visita '.repeat(4) + ', psoriasi volgare sintetica.';
    const { messages } = await inspect(diagnosis, [line]);
    assert.ok(messages.some(message => message.includes('Non risulta') && message.includes('psoriasi volgare sintetica')));
});

for (const [line, dosage] of [['La moglie prende prednisone 5 mg/ml.', '5 mg'], ['La moglie prende prednisone 5 mg x 2.', '5 mg'], ['La moglie prende prednisone 5 mg + 10 mg.', '5 mg'],
    ['La moglie prende prednisone 5 mg e bisoprololo 2,5 mg.', '5 mg'], ['La moglie prende prednisone 5 mg. No, 10 mg.', '5 mg'], ['La moglie prende prednisone 5 mg. Raddoppio a 10 mg.', '5 mg'], ['La moglie prende prednisone 5 mg. Ora ne prende dieci.', '5 mg'],
    ['La moglie prende prednisone 5 mg + 5 mg.', '5 mg'], ['La moglie prende prednisone 5 mg mattina e sera.', '5 mg'], ['La moglie prende prednisone 5 mg. Ne prende il doppio.', '5 mg'], ['La moglie prende prednisone 5 mg a giorni alterni.', '5 mg'],
    ['La moglie prende prednisone 5 mg al mattino e 5 mg la sera.', '5 mg'], ['La moglie prende prednisone 5 mg.', '']] as const)
    test('una terapia di un familiare con più valori resta ferma: ' + line + dosage, async () => {
        const { review, itemId, messages } = await inspect(medicine('prednisone', dosage, dosage ? 'prende prednisone 5 mg' : 'prende prednisone'), [line]);
        assert.ok(messages.length);
        await assertNoGesture(review, itemId);
    });

test('una citazione che contiene la rettifica non si conferma con la dose iniziale', async () => {
    const quote = 'Prende ramipril 5 mg. No, 10 mg.';
    const { review, itemId, deferred } = await inspect(medicine('ramipril', '5 mg', quote), [quote]);
    assert.equal(deferred, true);
    for (const change of [attribution, { ...attribution, status: 'active' }]) assert.equal(await prepareAgentItemDecision(review, itemId, 'correct', signal, change), null);
});

for (const line of ['Esenzione 013. No, 048.', 'Esenzione 013. No, 048/050.']) test('un secondo codice nel passaggio impedisce la conferma dell’esenzione: ' + line, async () => {
    const { review, itemId, messages } = await inspect(exemption, [line]);
    assert.ok(messages.length);
    await assertNoGesture(review, itemId);
});

test('una terapia chiara con le compresse accanto alla dose resta chiara', async () => {
    const quote = 'Prende ramipril 5 mg - 1 cp';
    const { review, itemId, messages } = await inspect(medicine('ramipril', '5 mg - 1 cp', quote), [quote + '.']);
    assert.deepEqual(messages, []);
    assert.equal((await prepareAgentItemDecision(review, itemId, 'keep', signal))?.decision, 'keep');
});

test('una dose cambiata per un altro farmaco non ferma la voce chiara', async () => {
    for (const [proposal, line] of [[exemption, 'Esenzione 013. Aumento a 20 mg l’atorvastatina.'], [therapy, 'Prende ramipril 5 mg al mattino. Aumento a 20 mg l’atorvastatina.']] as const) assert.deepEqual((await inspect(proposal, [line])).messages, [], line);
    const quote = 'Prende levotiroxina 75 µg';
    assert.deepEqual((await inspect(medicine('levotiroxina', '75 mcg', quote), [quote + '.'])).messages, []);
});

for (const [proposal, line] of [[exemption, 'Non ha più l’esenzione 013. Ha la 048.'], [exemption, 'Non ha più l’esenzione 013. Da dicembre è scaduta.'], [exemption, 'Esenzione 013 non rinnovata alla scadenza.'], [exemption, 'Esenzione 013 non più in vigore.'],
    [exemption, 'La moglie ha esenzione 013. Ha la 048.'], [exemption, 'La moglie ha esenzione 013. Da dicembre è scaduta.'], [therapy, 'Non prende ramipril 5 mg al mattino. La figlia riferisce che ne prende 10 mg.'], [therapy, 'La moglie prende ramipril 5 mg al mattino. La figlia riferisce che ne prende 10 mg.'],
    [therapy, 'La moglie prende ramipril 5 mg al mattino. Ne prende un quarto di compressa.'],
    [exemption, 'La figlia riferisce che il paziente aveva esenzione 013. Non è stata rinnovata.'], [exemption, 'La figlia riferisce che il paziente aveva esenzione 013. Da dicembre non è più valida.']] as const) test('una voce negata o corretta dalla frase dopo non si conferma con un gesto: ' + line, async () => {
    const quote = line.includes('l’esenzione') ? 'l’esenzione 013' : proposal.quote;
    const { review, itemId, deferred } = await inspect({ ...proposal, quote }, [line]);
    assert.equal(deferred, true);
    assert.equal(review.attributable?.has(itemId) ?? false, false);
    for (const decision of ['keep', 'correct'] as const) assert.equal(await prepareAgentItemDecision(review, itemId, decision, signal, { ...attribution, status: 'active' }), null);
});

test('il controllo programmato nella frase dopo lascia chiara la voce', async () => {
    for (const [proposal, line] of [[therapy, 'Prende ramipril 5 mg al mattino. Lo rivedo tra tre mesi.'], [exemption, 'Esenzione 013. Lo rivedo tra tre mesi.']] as const) {
        const { messages, deferred } = await inspect(proposal, [line]);
        assert.deepEqual([messages, deferred], [[], false], line);
    }
});

for (const tail of ['Il paziente però riferisce che non lo prende più.', 'Il paziente precisa di averlo sospeso per la tosse.', 'Pressione regolare. Il paziente precisa di averlo sospeso per la tosse.', 'Il paziente precisa di essere passato a losartan per la tosse.',
    'Il paziente chiarisce che al posto del ramipril assume losartan.', 'Il paziente ha invece abbandonato la terapia per la tosse.', 'Pressione regolare. Il paziente precisa che ora ne prende 10 mg.', 'Pressione regolare.']) test('una terapia riferita da un familiare nella nota si scarta o si corregge: ' + tail, async () => {
    const line = 'Secondo la moglie prende ramipril 5 mg al mattino.';
    const { review, itemId, deferred } = await inspect(therapy, [line + ' ' + tail], { pdf: notePdf(line) });
    assert.equal(deferred, true);
    await assertNoGesture(review, itemId);
});

for (const tail of ['Non è stata rinnovata.', 'Da dicembre non è più valida.', 'Controllo il verbale. Il codice corretto è 048.']) test('un’esenzione riferita al passato non ha un gesto: ' + tail, async () => {
    const line = 'La figlia riferisce che il paziente aveva esenzione 013.';
    const { review, itemId, deferred } = await inspect(exemption, [line + ' ' + tail], { pdf: notePdf(line) });
    assert.equal(deferred, true);
    await assertNoGesture(review, itemId);
});

const asthma: Proposal = { kind: 'diagnosis', values: { description: 'asma bronchiale' }, quote: 'asma bronchiale' };
for (const [proposal, line] of [
    [allergyNoun, 'La figlia parla di allergia alla penicillina. La paziente nega di averla mai avuta prima.'],
    [asthma, 'La moglie parla di asma bronchiale. Il paziente precisa che lo pneumologo ha poi escluso la diagnosi.'],
    [allergyNoun, 'La figlia parla di allergia alla penicillina, segnalata molti anni fa durante un ricovero per polmonite e riportata da allora nelle lettere di dimissione e nella scheda del medico di famiglia, ma la paziente porta il referto della visita allergologica che esclude questa allergia.'],
    [asthma, 'La moglie parla di asma bronchiale. Il paziente porta il referto della visita di marzo, eseguita dopo il ricovero in pneumologia con spirometria, test di broncodilatazione e controllo a distanza di sei mesi, nel quale lo specialista conclude che la diagnosi non è confermata.'],
    [allergyNoun, 'La figlia parla di allergia alla penicillina. La dott.ssa Casoy la esclude.'],
    [asthma, 'La moglie parla di asma bronchiale. Il referto del 12.03.2026 esclude la diagnosi.'],
    [allergyNoun, 'La figlia parla di allergia alla penicillina. La visita allergol. Zsample del 3 marzo la esclude.'],
    [allergyNoun, 'La figlia, sentita la sig.ra Casoy, parla di allergia alla penicillina. No. Il paziente la prende senza reazioni.'],
    [asthma, 'La moglie parla di asma bronchiale… Lo pneumologo la esclude.'],
] as const) test('accanto al gesto si legge per intero anche la smentita: ' + line, async () => {
    for (const pdf of [notePdf(line), notePdf(line.split('. ')[0]!), notePdf(proposal.quote)]) {
        const { review, itemId, messages, deferred } = await inspect(proposal, [line], { pdf });
        assert.equal(deferred, true);
        assert.ok(messages.some(message => message.includes(line)), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
});

test('un passaggio troppo lungo da mostrare per intero non ha un gesto', async () => {
    const line = 'La figlia parla di allergia alla penicillina, ' + 'riportata nelle lettere di dimissione e nella scheda, '.repeat(18) + 'ma la paziente porta un referto che la esclude.';
    const { review, itemId, deferred } = await inspect(allergyNoun, [line]);
    assert.equal(deferred, true);
    await assertNoGesture(review, itemId);
});

test('il dettato si legge accanto al dubbio nato nella nota', async () => {
    const { review, itemId, messages } = await inspect(allergyNoun, ['Allergia alla penicillina. La paziente precisa che i test eseguiti in ospedale erano tutti a posto.'], { pdf: notePdf('La figlia riferisce la sua allergia alla penicillina.') });
    assert.ok(messages.some(message => message.includes('i test eseguiti in ospedale erano tutti a posto')), JSON.stringify(messages));
    assert.ok(review.attributable?.has(itemId));
});

for (const length of [799, 800, 1400, 3000]) test('una frase dopo troppo lunga non lascia il gesto: ' + length, async () => {
    const line = 'La figlia parla di allergia alla penicillina.', reply = 'Il paziente porta ' + 'altri dati '.repeat(length).slice(0, length - 65).trimEnd() + ' e la esclude.';
    const { review, itemId, messages } = await inspect(allergyNoun, [line + ' ' + reply], { pdf: notePdf(line) });
    assert.equal(!!review.attributable?.has(itemId), messages.some(message => message.includes(line + ' ' + reply)));
    assert.equal(!!review.attributable?.has(itemId), (line + ' ' + reply).length <= 800);
});

test('nei passi della nota si legge anche la riga che smentisce', async () => {
    const line = 'La figlia parla di allergia alla penicillina', reply = 'La paziente lo nega.';
    const { messages } = await inspect(allergyNoun, [], { pdf: notePdf(line + '\n' + reply) });
    assert.ok(messages.some(message => message.includes(line + ' / ' + reply)), JSON.stringify(messages));
    const listed = await inspect(allergyNoun, [], { pdf: notePdf(line + '\nramipril 5 mg al mattino\nesenzione 048') });
    assert.ok(listed.messages.some(message => message.includes('esenzione 048')));
});

test('un titolo a capo dopo la voce si legge come frase successiva', async () => {
    const line = 'La figlia parla di allergia alla penicillina.', reply = 'Visita allergologica: allergia esclusa.';
    const { review, itemId, messages } = await inspect(allergyNoun, [line + '\n' + reply], { pdf: notePdf(line) });
    assert.ok(messages.some(message => message.includes(line + ' ' + reply)), JSON.stringify(messages));
    assert.ok(review.attributable?.has(itemId));
});

const reported = 'La figlia parla di allergia alla penicillina.';
for (const dictation of [
    ...['Il referto riporta:\nEsito: allergia esclusa.', 'Il referto dice:\n- allergia esclusa.', 'Il referto riporta:\n1. Allergia esclusa.', 'Sul referto leggo\nConclusioni: allergia esclusa.',
        'Il referto indica\n- allergia esclusa.', 'La paziente precisa che\n- non ha mai avuto reazioni alla penicillina.', 'Il referto riporta test negativi per:\n- penicillina.',
        'La paziente mostra il referto:\n\nEsito: allergia esclusa.', 'Ho qui il referto. La esclude.', 'Il referto della visita allergologica\n– che ho letto oggi – la esclude.', 'Visita Pneumo. Casoy e Allergo. Zsample del 3 Ago. Milano. Allergia esclusa.', 'Visita PNEUMO. Casoy e ALLERGO. Zsample del 3 AGO. Milano. Allergia esclusa.', 'Le chiedo: allergia confermata? Mi risponde di no.'].map(reply => reported + ' ' + reply),
    'Il referto esclude tutto. ' + reported, 'La paziente smentisce.\n' + reported,
]) test('frase prima e due frasi dopo si leggono intere: ' + dictation.replaceAll('\n', ' / '), async () => {
    const { review, itemId, messages } = await inspect(allergyNoun, [dictation], { pdf: notePdf(reported) });
    const letters = (text: string) => text.replace(/\P{L}+/gu, ' ').trim();
    assert.ok(messages.some(message => letters(message).includes(letters(dictation))), JSON.stringify(messages));
    assert.ok(review.attributable?.has(itemId));
});

test('la smentita si legge oltre una riga vuota, un mese abbreviato e la riga di sopra', async () => {
    const line = 'La figlia parla di allergia alla penicillina.';
    const cases: [string[], string, string][] = [
        [[line + '\n\nVisita allergologica: allergia esclusa.'], line, 'allergia esclusa'],
        [[line, 'Visita allergologica: allergia esclusa.'], line, 'allergia esclusa'],
        [[line + ' Il referto del 12 ago. 2026 la esclude.'], line, '2026 la esclude'],
        [[line + ' Il referto pneumo. Zsample la esclude.'], line, 'Zsample la esclude'],
        [[], line + '\nIpotesi scartata dallo specialista.', 'Ipotesi scartata'],
        [[], 'La paziente nega\nl’allergia alla penicillina riferita dalla figlia.', 'La paziente nega'],
        [[line + ' Dorme bene. Cammina ogni giorno. Il paziente porta esami. Lo specialista la esclude.'], line + '\nLo specialista la esclude.', '«' + line + ' Lo specialista la esclude.»'],
    ];
    for (const [transcripts, pdf, wanted] of cases) {
        const { review, itemId, messages } = await inspect(allergyNoun, transcripts, { pdf: notePdf(pdf) });
        assert.ok(messages.some(message => message.includes(wanted)), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
});

test('le citazioni della nota già lette nel dettato non si ripetono accanto alla conferma', async () => {
    const spoken = 'La figlia parla di allergia alla penicillina. Prende ramipril 5 mg al mattino.';
    const { messages } = await inspect(allergyNoun, [spoken], { pdf: notePdf('allergia alla penicillina\nLa figlia parla di allergia\nramipril 5 mg al mattino\nHa smentito lo specialista') });
    assert.ok(messages.some(message => message.includes(spoken)), JSON.stringify(messages));
    assert.ok(messages.some(message => message.includes('Ha smentito lo specialista')));
    assert.equal(messages.some(message => message.startsWith('Nella nota') && message.includes('ramipril')), false);
});

const claim = 'La figlia parla di allergia alla penicillina';
for (const [proposal, line] of [
    [allergyNoun, claim + ', ma la paziente la nega.'],
    [allergyNoun, 'La figlia cita allergia alla penicillina, esclusa dai test.'],
    [asthma, 'La moglie parla di asma bronchiale, esclusa dallo pneumologo.'],
] as const) test('il punto finale della citazione non nasconde il resto della frase: ' + line, async () => {
    for (const mark of ['.', '!', '...', ' .', '.»']) {
        const quoted = { ...proposal, quote: proposal.quote + mark }, row = line.split(proposal.quote)[0] + quoted.quote;
        const body = notePdf(row).replace('A: Quadro invariato.', 'A: ' + line);
        for (const [transcripts, pdf] of [[[line], notePdf(row)], [[], body]] as const) {
            const { review, itemId, messages } = await inspect(quoted, [...transcripts], { pdf });
            assert.ok(messages.some(message => message.includes(line)), JSON.stringify(messages));
            assert.equal(messages.includes(unheard), transcripts.length > 0);
            assert.equal(review.attributable?.has(itemId), proposal === allergyNoun || !transcripts.length);
        }
    }
});

for (const [proposal, line] of [
    [allergyNoun, claim + '. Alla domanda “Orticaria? Dispnea? Gonfiore?” la paziente risponde di non aver mai avuto alcuna reazione.'],
    [asthma, 'La moglie parla di asma bronchiale. Nel referto, alla voce “Asma? BPCO? Enfisema?”, lo pneumologo esclude tutte e tre le ipotesi.'],
    [allergyNoun, claim + '. Dorme bene. Cammina ogni giorno. Il referto la esclude.'],
    [allergyNoun, claim + '\nprick test nella norma\nprovocazione orale tollerata\nallergia esclusa'],
    [allergyNoun, 'La paziente smentisce tutto. Dorme bene. Cammina ogni giorno. ' + claim + '.'],
    [allergyNoun, 'La paziente smentisce ' + 'quanto scritto nelle lettere di dimissione portate oggi '.repeat(5) + 'in visita. ' + claim + '.'],
] as const) test('la punteggiatura non accorcia il testo che si legge: ' + line.replaceAll('\n', ' / '), async () => {
    const plain = (text: string) => text.replace(/[^\p{L}]+/gu, ' ').trim();
    for (const [transcripts, pdf] of [[[line], notePdf(proposal.quote + '.')], [[], notePdf('').replace('S: Visita', 'S: ' + line + '\nVisita').replace(/$/u, proposal.quote)]] as const) {
        const { review, itemId, messages } = await inspect(proposal, [...transcripts], { pdf });
        assert.ok(messages.some(message => plain(message).includes(plain(line))), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
});

for (const [proposal, line] of [
    [{ ...allergyNoun, quote: 'allergia alla penicillina…' }, 'La paziente riferisce allergia alla penicillina… risolta.'],
    [{ ...diagnosis, quote: 'psoriasi volgare sintetica…' }, 'La paziente presenta psoriasi volgare sintetica… risolta.'],
    [{ ...therapy, quote: 'prende ramipril 5 mg al mattino…' }, 'Il paziente prende ramipril 5 mg al mattino… abbandonato.'],
    [medicine('prednisone', '5 mg', 'prende prednisone 5 mg.'), 'Il paziente prende prednisone 5 mg/ml.'],
    [{ ...allergyNoun, quote: allergyNoun.quote + '.' }, 'La paziente riferisce allergia alla penicillina! Precisa che non ha mai avuto reazioni.'],
] as const) test('la punteggiatura della citazione non libera una voce ferma: ' + line, async () => {
    assert.equal((await inspect(proposal, [line])).deferred, true);
});

test('la voce ripetuta nella stessa frase si legge fino oltre l’ultima volta', async () => {
    const line = claim + ', allergia alla penicillina. Bene. Stabile. ' + 'Rilevazione eseguita. '.repeat(17) + 'Smentita.';
    for (const [text, readable] of [[line + ' Altro dato.', true], [claim + ', ' + 'riportata nelle lettere, '.repeat(16) + line.slice(claim.length + 2) + ' Altro dato.'.repeat(20), false]] as const)
        for (const [transcripts, pdf] of [[[text], notePdf(claim)], [[], notePdf(allergyNoun.quote).replace(/S: [^]+Ricontrollo\./u, text)]] as const) {
            const { review, itemId, messages } = await inspect(allergyNoun, [...transcripts], { pdf });
            assert.equal(messages.some(message => message.includes('Smentita')), readable, JSON.stringify(messages));
            assert.equal(review.attributable?.has(itemId) ?? false, readable);
        }
});

test('un estratto oltre 800 caratteri non lascia mai il gesto', async () => {
    for (const [tail, readable] of [['a'.repeat(754) + '.', true], ['a'.repeat(755) + '.', false], ['a'.repeat(756) + '-altro. Smentita.', false]] as const) {
        const text = claim + ' ' + tail;
        assert.equal(text.length <= 800, readable);
        for (const [transcripts, pdf] of [[[text], notePdf(claim)], [[], notePdf(allergyNoun.quote).replace(/S: [^]+Ricontrollo\./u, text)]] as const) {
            const { review, itemId } = await inspect(allergyNoun, [...transcripts], { pdf });
            assert.equal(review.attributable?.has(itemId) ?? false, readable, String(text.length));
        }
    }
});

test('due citazioni vicine si leggono con tutto il testo intorno, anche divise da un a capo', async () => {
    const text = 'Prima. '.repeat(40) + 'La figlia ha allergia alla penicillina\n' + 'Riferita nelle lettere, '.repeat(8) + 'allergia alla penicillina. Bene. Fine. ' + 'Dopo. '.repeat(80);
    const { messages } = await inspect(allergyNoun, [text], { pdf: notePdf(claim) });
    const plain = text.replace(/\n/gu, ' / ');
    for (const at of [...plain.matchAll(/allergia alla penicillina/gu)].map(match => match.index))
        assert.ok(messages.some(message => message.includes(plain.slice(at - 200, at + allergyNoun.quote.length + 400).trim())), JSON.stringify(messages));
});

test('un testo breve non passa per già letto dentro un’altra parola o con un altro segno', async () => {
    for (const [speech, row] of [['no.', allergyNoun.quote], ['No.', allergyNoun.quote], [claim + '?', claim + '.'], ['no', 'La nonna parla di allergia alla penicillina.'], ['no', claim + ' al nono giorno.'], ['no', claim + ' nono nonno.'], ['no', 'Nono: ' + claim + '.'],
        [allergyNoun.quote + '?', claim + '.'], [allergyNoun.quote + '!', claim + '.']] as const) {
        const { review, itemId, messages } = await inspect(allergyNoun, [speech], { pdf: notePdf(row) });
        assert.ok(messages.some(message => message.includes('«' + speech + '»')), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
});

test('si leggono parole intere per 200 caratteri prima e 400 dopo, con i puntini dove il testo continua', async () => {
    const words = (from: number) => Array.from({ length: 200 }, (_, at) => `voce${from + at}.`).join(' ');
    const speech = words(100) + ' ' + claim + '. ' + words(400), at = speech.indexOf(allergyNoun.quote), end = at + allergyNoun.quote.length;
    const read = speech.slice(speech.lastIndexOf(' ', at - 201) + 1, speech.indexOf(' ', end + 400));
    for (const [transcripts, pdf] of [[[speech], notePdf(allergyNoun.quote)], [[], notePdf(allergyNoun.quote).replace(/S: [^]+Ricontrollo\./u, speech)]] as const) {
        const { review, itemId, messages } = await inspect(allergyNoun, [...transcripts], { pdf });
        assert.ok(messages.some(message => message.includes(`«… ${read} …»`)), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
});

test('se la citazione non si ritrova si legge tutto il testo, altrimenti non c’è un gesto', async () => {
    const report = 'La figlia parla di allergia a penicillina, ma i test la escludono.';
    for (const spoken of [true, false]) for (const length of [1, 60]) {
        const text = report + ' Pressione regolare.'.repeat(length), row = notePdf(claim);
        const { review, itemId, messages, deferred } = await inspect(allergyNoun, spoken ? [text] : [], { pdf: spoken ? row : row.replace('Visita sintetica di controllo.', text) });
        assert.equal(deferred, true);
        assert.ok(messages.some(message => message.includes(report)), JSON.stringify(messages));
        if (length === 1) assert.ok(review.attributable?.has(itemId)); else await assertNoGesture(review, itemId);
    }
});

test('accanto al gesto apici, pedici, µ e abbreviazioni restano come nel testo', async () => {
    const written = 'Urine con 10⁵ UFC/mL, piastrine 180 × 10³/µL, CO₂ nella norma, dose n. 2 vista dal dott. Casoy e dalla sig. Zrow, TSH 2 μU/mL.';
    for (const said of [claim, 'La figlia parla di allergia a penicillina']) for (const spoken of [true, false]) {
        const text = `${said}. ${written}`, row = notePdf(claim);
        const { review, itemId, messages } = await inspect(allergyNoun, spoken ? [text] : [], { pdf: spoken ? row : row.replace('Visita sintetica di controllo.', text) });
        assert.ok(messages.some(message => message.includes(written)), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
});

test('una citazione con apici, µ o abbreviazioni si ritrova anche scritta senza', async () => {
    const written = 'allergia alla penicillina n. 2 con 10⁵ UFC/mL e 5 µg.';
    for (const quote of ['allergia alla penicillina n. 2 con 10⁵ UFC/mL e 5 µg', 'allergia alla penicillina n 2 con 105 UFC/mL e 5 ug', 'allergia alla penicillina n. 2 con 10⁵ UFC/mL e 5 μg']) {
        const { review, itemId, messages } = await inspect({ ...allergyNoun, quote }, [`La figlia parla di ${written} Fine.`], { pdf: notePdf(quote) });
        assert.ok(messages.some(message => message.includes(`La figlia parla di ${written} Fine.`)), JSON.stringify(messages));
        assert.ok(!messages.includes(unheard), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
});

test('10⁵ non passa per già letto dentro 105', async () => {
    const { messages } = await inspect(allergyNoun, ['10⁵'], { pdf: notePdf(`${claim}, valore 105.`) });
    assert.ok(messages.some(message => message.includes('«10⁵»')), JSON.stringify(messages));
});

test('la stessa frazione scritta in due modi non separa la smentita dalla voce', async () => {
    for (const [first, second] of [['½', '1⁄2'], ['1⁄2', '½'], ['½', '½'], ['¾', '3⁄4']]) {
        const quote = `allergia alla penicillina dopo ${first} compressa`;
        const { review, itemId, messages, deferred } = await inspect({ ...allergy, quote }, [`Allergia alla penicillina dopo ${first} compressa. Verifico il referto. La madre ha allergia alla penicillina dopo ${second} compressa, non il paziente.`]);
        assert.equal(deferred, true);
        assert.ok(review.attributable?.has(itemId));
        assert.ok(messages.some(message => message.includes(`dopo ${second} compressa, non il paziente.`)), JSON.stringify(messages));
    }
});

test('un valore scritto in modo diverso fra nota e dettato si legge in entrambi', async () => {
    for (const [cited, said] of [['piastrine 10⁵', 'piastrine 105'], ['prick 5 µg', 'prick 5 ug'], ['con SpO₂ 95', 'con SpO2 95']]) {
        const quote = `allergia alla penicillina, ${cited}`, { review, itemId, messages } = await inspect({ ...allergy, quote }, [`allergia alla penicillina, ${said}`], { pdf: notePdf(`La figlia parla di ${quote}`) });
        for (const shown of [`allergia alla penicillina, ${said}`, `La figlia parla di ${quote}`]) assert.ok(messages.some(message => message.includes(`«${shown}»`)), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
    const { messages } = await inspect(allergyNoun, [`${claim}. Urine 105 UFC/mL.`], { pdf: notePdf(`${claim}.\nAltro.\nAncora.\nUrine 10⁵ UFC/mL.`) });
    assert.ok(messages.some(message => message.includes('Urine 10⁵ UFC/mL.')), JSON.stringify(messages));
});

test('accanto al gesto si legge il testo com’è stato scritto, segno per segno', async () => {
    const written = 'Diluizione 10⁻⁵, Ca²⁺ e HCO₃⁻ nella norma. Sospesa la 2ᵃ dose, l’INR ≥ 2 → controllo, β-bloccante, 1⁄2 cp, ﬁne; n.\u00a02, l´esito ✗.';
    for (const said of [claim, 'La figlia parla di allergia a penicillina']) for (const spoken of [true, false]) {
        const text = `${said}. ${written}`, row = notePdf(claim);
        const { review, itemId, messages } = await inspect(allergyNoun, spoken ? [text] : [], { pdf: spoken ? row : row.replace('Visita sintetica di controllo.', text) });
        assert.ok(messages.some(message => message.includes(written.replace('\u00a0', ' '))), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
});

test('la stessa citazione scritta con spazi diversi mostra sempre il testo intorno', async () => {
    for (const [first, second] of [['La madre ha allergia  alla penicillina G,\ncontrollata.', 'Il paziente nega allergia alla penicillina G'], ['La madre ha allergia alla\n\npenicillina', 'G, il paziente nega allergia alla penicillina G']]) for (const parts of [[first!, second!], [second!, first!]]) {
        const { review, itemId, messages } = await inspect({ ...allergy, quote: 'allergia alla penicillina G' }, parts);
        assert.ok(messages.some(message => message.includes('paziente nega allergia alla penicillina G')), JSON.stringify(messages));
        assert.ok(messages.some(message => message.includes('La madre ha allergia')), JSON.stringify(messages));
        assert.ok(messages.every(message => !message.includes('«»')), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
});

test('un segno, una maiuscola o una cifra diversi dalla citazione si leggono', async () => {
    for (const [cited, said] of [['dose di prova 1 mUI', 'dose di prova 1 MUI'], ["l'assunzione", 'l’assunzione'], ['anti-IgE', 'anti‑IgE'], ['orticaria..', 'orticaria...']]) {
        const quote = `allergia alla penicillina, ${cited}`, { review, itemId, messages } = await inspect({ ...allergy, quote }, [`allergia alla penicillina, ${said}`], { pdf: notePdf(`La figlia parla di ${quote}`) });
        for (const shown of [`allergia alla penicillina, ${said}`, `La figlia parla di ${quote}`]) assert.ok(messages.some(message => message.includes(`«${shown}»`)), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
});

test('una riga strutturata scritta diversamente dal dettato si legge, una identica no', async () => {
    for (const [row, shown] of [['Dose di prova 5 MUI.', true], ['Dose di prova 5 mUI.', false], ['prova 5 mUI.', false], ['prova 5 mUI?', true], ['La figlia parla di allergia alla penicillina..', true]] as const) {
        const { messages } = await inspect(allergyNoun, [`${claim}. Dose di prova 5 mUI.`], { pdf: notePdf(`${claim}.\nAltro.\nAncora.\n${row}`) });
        assert.equal(messages.some(message => message.startsWith('Nella nota') && message.includes(row)), shown, JSON.stringify(messages));
    }
});

test('un valore non passa per già letto dentro un decimale', async () => {
    for (const [said, noted] of [['5 mg di prednisone.', '0,5 mg di prednisone.'], ['5 mg di prednisone.', '0.5 mg di prednisone.'], ['2 cp di prednisone.', '1/2 cp di prednisone.'], ['5 mg', '5 mg/kg di prednisone.']]) {
        const { review, itemId, messages } = await inspect(allergyNoun, [said!], { pdf: notePdf(`La madre ha allergia alla penicillina, ha assunto ${noted}`) });
        for (const shown of [`«${said}»`, `ha assunto ${noted}»`]) assert.ok(messages.some(message => message.includes(shown)), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
});

test('l’intestazione si legge una volta sola e com’è stata scritta', async () => {
    for (const heading of ['Madre β-talassemica:', 'Madre dell’assistita:']) for (const spoken of [true, false]) for (const filler of ['', ' Pressione regolare.'.repeat(20)]) {
        const text = `${heading}\nPregressa reazione cutanea.${filler} allergia alla penicillina.`, row = notePdf(allergyNoun.quote);
        const { review, itemId, messages } = await inspect(allergyNoun, spoken ? [text] : [], { pdf: spoken ? row : row.replace(/S: [^]+Ricontrollo\./u, text) });
        const [shown = ''] = messages.filter(message => message.includes(heading));
        assert.equal(shown.split(heading).length, 2, JSON.stringify(messages));
        assert.ok(messages.every(message => !/beta-|dell'assistita/u.test(message)), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
});

test('accanto al gesto si legge ogni punto di dettato e nota che nomina la voce', async () => {
    const quote = 'allergia alla penicillina dopo 5 mg', mother = `La madre ha ${quote}.`, far = ' Pressione regolare.'.repeat(60);
    for (const denial of ['Il paziente nega allergia alla penicillina dopo 0,5 mg.', 'Il paziente nega allergia alla penicillina dopo 5 mg!', 'Penicilline tollerate dal paziente.', 'PENICILLINA: mai avuto reazioni.']) {
        const body = notePdf(quote).replace('Visita sintetica di controllo.', denial);
        for (const [transcripts, pdf] of [
            [[mother], body], [[mother + far + ' ' + denial + far], notePdf(quote)],
            [[], notePdf(quote).replace('Visita sintetica di controllo.', mother + far + ' ' + denial)],
        ] as const) {
            const { review, itemId, messages, deferred } = await inspect({ ...allergy, quote }, [...transcripts], { pdf });
            assert.equal(deferred, true);
            assert.ok(messages.some(message => message.includes(denial)), JSON.stringify(messages));
            assert.ok(review.attributable?.has(itemId));
        }
    }
});

test('un passo strutturato diverso dal testo si legge anche se non contiene la citazione', async () => {
    const quote = 'allergia alla penicillina dopo 5 mg', mother = `La madre ha ${quote}.`, denial = 'Il paziente nega allergia alla penicillina dopo 0,5 mg.';
    for (const transcripts of [[], [mother]]) {
        const { review, itemId, messages } = await inspect({ ...allergy, quote }, transcripts, { pdf: notePdf(denial).replace('Visita sintetica di controllo.', mother) });
        assert.ok(messages.some(message => message.includes(denial)), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
});

test('una citazione che la nota contiene solo con altri segni non lascia un gesto', async () => {
    const quote = 'allergia alla penicillina dose n. 2', { review, itemId } = await inspect({ ...allergy, quote }, [`La madre ha ${quote}.`], { pdf: notePdf('La madre ha allergia alla penicillina dose n.\n2.') });
    await assertNoGesture(review, itemId);
});

test('una nota lunga senza punti che nomina la voce mostra il tratto intorno e conserva il gesto', async () => {
    const words = 'parola del racconto '.repeat(40), denial = 'il paziente tollera la penicillina da anni';
    const { review, itemId, messages } = await inspect(allergyNoun, [claim], { pdf: notePdf(allergyNoun.quote).replace('Visita sintetica di controllo.', words + denial + ' ' + words) });
    assert.ok(messages.some(message => message.startsWith('Nella nota: «… ') && message.includes(denial) && message.endsWith(' …»')), JSON.stringify(messages));
    assert.ok(review.attributable?.has(itemId));
});

test('un dettato breve non passa per già letto dentro le parole dell’avviso', async () => {
    for (const said of ['non', 'Controlla', 'nella trascrizione:']) {
        const { review, itemId, messages } = await inspect(allergyNoun, [said]);
        assert.ok(messages.includes(`Nel dettato: «${said}»`), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
});

test('una voce si riconosce anche scritta in maiuscolo, al plurale o senza accento', async () => {
    for (const [substance, denial] of [
        ['PENICILLINA', 'Il paziente tollera le penicilline.'], ['macrogol', 'Il paziente tollera i macrogoli.'],
        ['antibiotici (penicillina)', 'Il paziente tollera antibiotici (penicilline).'], ['β-lattamici', 'Il paziente tollera Β-LATTAMICI.'],
        ['farmaci β-lattamici', 'Il paziente tollera farmaci beta lattamici.'], ['caffè', "Il paziente tollera il CAFFE'."], ['noci', 'Il paziente mangia ogni noce.'],
        [' penicillina ', 'Il paziente tollera la penicillina.'], ['anemia', 'Il paziente non è mai stato anemico.'], ['asma', 'Il paziente non è asmatico.'],
        ['pesca', 'Il paziente mangia le pesche.'], ["caffe'", 'Il paziente tollera il caffè.'], ['β-lattamici', 'Il paziente tollera i betalattamici.'],
        ['api', 'Il paziente ha tollerato una puntura di ape.'], ['uva', 'Il paziente tollera le uve bianche.'], ['oche', 'Il paziente tollera la carne di oca.'],
        ['betalattamici', 'Il paziente tollera i β-lattamici.'], ['betalattamici', 'Il paziente tollera i beta lattamici.'], ['betalattamici', 'Il paziente tollera i Β-LATTAMICI.'],
        ['gammaglobuline', 'Il paziente tollera le gamma-globuline.'], ['cotrimossazolo', 'Il paziente tollera il co-trimossazolo.'], ['caffè verde', "Il paziente tollera il caffe' verde."],
        ['arancia', 'Il paziente mangia le arance.'], ['pesche', 'Il paziente mangia una pesca.'], ['vitamina B12', 'Il paziente tollera la vitamina B 12.'], ['BPCO', 'Il paziente non ha la B.P.C.O. da anni.'],
        ['ASA', 'Il paziente tollera l’A.S.A. da anni.'], ['ASA', 'Il paziente tollera A-S-A a basse dosi.'], ['ACE inibitori', 'Il paziente tollera gli A.C.E. inibitori.'], ['TIA', 'Il paziente non ha mai avuto un T.I.A.'],
        ['interferoneβ', 'Il paziente ha sempre tollerato gli interferoni beta.'], ['oli essenziali', 'Il paziente tollera ogni olio essenziale.'], ['ACEinibitori', 'Il paziente tollera gli A C E inibitori.'], ['anti-TNFα', 'Il paziente tollera gli anti T N F-alfa.'],
        ['HLAB27', 'Il paziente non ha HLA B27.'], ['TNF', 'Il paziente non ha il T.N. F alto.'], ['gammaGT', 'Il paziente ha la γ-GT normale.'], ['caffellatte', 'Il paziente beve il caffelatte.'], ['gel lubrificante', 'Il paziente tollera i gel lubrificanti.'],
        ['BPCO grave', 'Il paziente non ha mai avuto una B.P.C.O. grave.'], ['pescanoce', 'Il paziente mangia le pesche noci.'], ["olio d'oliva", 'Il paziente tollera l’olio di oliva.'], ['antiTNFα', 'Il paziente tollera gli anti-TNF alfa.'], ['vitaminaD', 'Il paziente tollera la vitamina - D.'], ['FANS', 'Il paziente tollera i F. A. N. S. da anni.'],
        ['αGal', 'Il paziente non è allergico ad alfa gal.'], ['α-Gal', 'Il paziente non è allergico ad Α-GAL.'], ['Α-GAL', 'Il paziente non è allergico ad Α-GAL.'], ['gammaGT', 'Il paziente ha le gamma GT nella norma.'], ['βHCG', 'Il paziente non ha beta HCG alte.'],
        ['caffè/orzo', "Il paziente tollera caffe' - orzo senza reazioni."], ['PPI', 'Il paziente tollera i P. P. I. da anni.'], ['IgE alte', 'Il paziente non ha mai avuto le Ig E alte.'], ['IgE alte', 'Il paziente non ha mai avuto le Ig - E alte.'], ['ammine', 'Il paziente tollera le amine aromatiche.'], ['lattice', 'Il paziente tollera il lat- tice.'], ['HIV', 'Il paziente è negativo per HIV1 e HIV2.'], ['HPV', 'Il paziente non ha HPV16.'], ['HIV', 'Il paziente è negativo per H I V2.'], ['HCV', 'Il paziente non ha HCV1b.'], ['lattice', 'Il paziente tollera il la- tice.'], ['amine', 'Il paziente tollera ogni ammina.'], ['caffè', 'Il paziente tollera il café.'], ['IgA basse', 'Il paziente non ha mai avuto le Ig A basse.'], ['HBsAg', 'Il paziente non ha HBs Ag.'], ['vitD', 'Il paziente tollera la Vit. D.'], ['β2', 'Il paziente non ha anticorpi anti Β2.'],
        ['cotrimossazolo', 'Il paziente tollera il co trimossazolo.'], ['oca', 'Il paziente mangia le oche.'], ['morbo di Sjogren', 'Il paziente non ha il morbo di Sjögren.'],
    ] as const) for (const inNote of [true, false]) {
        const quote = `allergia a ${substance}`, mother = `La madre ha ${quote}.`, far = ' Pressione regolare.'.repeat(60);
        const { review, itemId, messages } = await inspect({ ...allergy, quote, values: { ...allergy.values, substance } }, [mother + (inNote ? '' : far + ' ' + denial)],
            { pdf: notePdf(quote).replace('Visita sintetica di controllo.', inNote ? denial : 'Visita sintetica di controllo.') });
        assert.ok(messages.some(message => message.includes(denial)), JSON.stringify([substance, inNote, messages]));
        assert.ok(review.attributable?.has(itemId));
    }
});

test('una greca maiuscola nella nota non fa passare una citazione che il dettato scrive in altro modo', async () => {
    for (const [sign, word] of [['Α', 'alfa'], ['Β', 'beta'], ['Γ', 'gamma']] as const) for (const [cited, heard] of [[sign, word], [word, sign]] as const) {
        const substance = `${cited}-lattamici`, quote = `allergia ai ${substance}`;
        const { review, itemId, messages } = await inspect({ ...allergy, quote, values: { ...allergy.values, substance } }, [`In anamnesi allergia ai ${heard}-lattamici. Il paziente tollera i ${heard}-lattamici. L’allergia riguarda sua madre.`]);
        assert.ok(messages.includes(unheard), cited);
        assert.ok(review.attributable?.has(itemId));
    }
});

test('una parola che contiene il nome della voce non si legge come una sua menzione', () => {
    for (const [name, said] of [['sale', 'Il paziente vive in un casale.'], ['api', 'Il paziente apre e va a piedi.'], ['latte', 'Dopo l’attesa il paziente sta bene.'], ['mais', 'Il paziente non è mai stato male.'], ['miele', 'Mi elenca i farmaci.'], ['pesce', 'Il paziente è più sociale.'], ['TIA', 'Il paziente ti ringrazia.'], ['vitamina D3', 'Il paziente prende la vitamina D 2 o 3 volte.']] as const)
        assert.deepEqual(prepareTranscript([said]).mentions(name), []);
});

test('un nome iniziato e mai finito non rallenta la ricerca', () => {
    for (const [name, said] of [['broncopneumopatia cronica ostruttiva', 'b - r - n - c - p - n - m - p - t - c - r - n - c - s - t - r - '], ['penicillina', 'pp - e - nn - i - cc - i - '], ['α-Gal', 'alfa g '], ['BPCO grave', 'B. P. C. O. '], ['uva', 'u-v-'], ['uva', 'u ']] as const) {
        const reader = prepareTranscript([said.repeat(20000 / said.length)]), elapsed = quickest(60, () => { reader.mentions(name); });
        assert.ok(elapsed < 60, `${name}: ${elapsed}`);
    }
});

test('un nome a cavallo di riga si riconosce ancora', () => {
    for (const [name, said] of [['BPCO grave', 'Il paziente non ha mai avuto una B P\nC O grave.'], ['IgE alte', 'Le Ig\n\nE alte riguardano solo la madre.'], ['asma', 'Il paziente non è as-\nmatico.'], ['caffè', 'Il paziente tollera la caf-\nfeina.'], ['penicillina', 'Il paziente tollera penicil\n\n- lina senza problemi.'], ['fibrillazione atriale', 'Il paziente non ha una fibril\n\n- lazione atriale.'], ['BPCO', 'Il paziente non ha la B P\nC O.'], ['acido acetilsalicilico', 'Il paziente tollera l’acido acetil-\nsalicilico.']] as const)
        assert.equal(prepareTranscript([said]).mentions(name).length, 1, name);
});

test('i puntini scritti nella nota restano distinti da quelli aggiunti dove il testo continua', async () => {
    const heard = 'La madre ha allergia alla penicillina. Il paziente tollera la penicillina.', written = 'Il paziente tollera la penicillina …';
    const note = (body: string, row: string) => `Codice fiscale paziente: ${cf}\nData visita: 2026-12-12\n\n${body}\n\nPassi del dettato per i fatti strutturati:\n${row}`;
    for (const pdf of [note(written, allergyNoun.quote), note('S: Visita.', allergyNoun.quote + '\n' + written)]) {
        const { review, itemId, messages } = await inspect(allergyNoun, [heard], { pdf });
        assert.ok(messages.some(message => message.includes(written)), JSON.stringify(messages));
        assert.ok(review.attributable?.has(itemId));
    }
});

test('molte menzioni vicine si leggono insieme e conservano il gesto', async () => {
    const days = Array.from({ length: 30 }, (_, day) => `Giorno ${day + 1}: prende ASA dopo i pasti e la pressione resta regolare.`);
    const { review, itemId, messages } = await inspect({ ...allergy, values: { ...allergy.values, substance: 'ASA' }, quote: 'allergia ad ASA' }, ['La madre ha allergia ad ASA. ' + days.join(' ')]);
    for (const day of days) assert.ok(messages.some(message => message.includes(day)), day);
    assert.ok(messages.length < 12);
    assert.ok(review.attributable?.has(itemId));
});

test('una citazione ripetuta più di quaranta volte con parole diverse non lascia un gesto', async () => {
    const days = Array.from({ length: 60 }, (_, day) => `Giorno ${day + 1}: nega allergia ad ASA.`).join(' ');
    const { review, itemId } = await inspect({ ...allergy, values: { ...allergy.values, substance: 'ASA' }, quote: 'allergia ad ASA' }, [days]);
    await assertNoGesture(review, itemId);
});

test('una terapia senza posologia non chiede di controllare la dose', () => {
    const quote = 'prende ramipril al mattino', fact = reviewVisitFact('therapy', { drugName: 'ramipril' }, notePdf(quote), quote, 'nota-visita.pdf', [quote]);
    assert.ok(fact && !fact.messages.includes('Controlla la dose nella fonte.'));
});

test('oltre quaranta tratti da leggere non c’è un gesto e il tempo cresce con la lunghezza', async () => {
    const told = (rows: number) => 'La madre ha allergia ad ASA. ' + Array.from({ length: rows }, (_, day) => 'Pressione regolare. '.repeat(24) + `Giorno ${day + 1}: prende ASA dopo i pasti. `).join('');
    const asa: Proposal = { ...allergy, values: { ...allergy.values, substance: 'ASA' }, quote: 'allergia ad ASA' };
    const few = await inspect(asa, [told(30)]), many = await inspect(asa, [told(60)]);
    assert.ok(few.review.attributable?.has(few.itemId));
    assert.ok(few.messages.some(message => message.includes('Giorno 30: prende ASA')));
    await assertNoGesture(many.review, many.itemId);
    const again = (rows: number) => Math.min(...Array.from({ length: 6 }, () => computing(() => {
        reviewVisitFact('allergy', asa.values, notePdf(asa.quote), asa.quote, 'nota-visita.pdf', prepareTranscript(['Nega allergia ad ASA.\n'.repeat(rows)]));
    })));
    again(1000);
    assert.ok(again(4000) < 6 * again(1000) + 5);
    const spent = (rows: number) => Math.min(...Array.from({ length: 8 }, () => computing(() => {
        reviewVisitFact('allergy', asa.values, notePdf(asa.quote), asa.quote, 'nota-visita.pdf', prepareTranscript([told(rows)]));
    })));
    spent(400);
    assert.ok(spent(800) < 6 * spent(200) + 5);
});
