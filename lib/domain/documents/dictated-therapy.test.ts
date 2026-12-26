import { demoIdentifier, expandDemoIdentifiers } from '../../fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { reviewAgentFact } from '../../agent-visit-facts';
import { reviewVisitFact } from '../../visit-spoken-context';
import { decideByPhysician, dossierFactBlockers, splitDossierUnits, type DossierFact } from './dossier-import';
import { dossierFieldRecheck, preparedDossierFacts, preparedFactEligible } from './dossier-prepared';

const cf = demoIdentifier(7), date = '2026-12-20', now = new Date('2026-12-24T10:00:00Z');
const spokenFile = 'trascrizione-visita.pdf', letterFile = 'lettera-sintetica.pdf';
const denial = 'Il testo nega questa informazione: correggi il fatto o rifiutalo.';
type Drug = { drugName?: string; dosage?: string; status?: string };

function prepared(text: string, drug: Drug, fileName = spokenFile, quote = text): DossierFact {
    const { facts } = preparedDossierFacts({
        source: { sha256: 'a'.repeat(64), fileName, patient: null, documentDate: date, documentType: 'visita', summary: null,
            facts: [{ kind: 'therapy', values: { drugName: 'ramipril', dosage: '5 mg', status: 'active', ...drug }, quote }],
            coverage: { pages: 1, unreadablePages: [], complete: true, note: '' } },
        text, units: splitDossierUnits(text, null).units, documentDate: date, parserFacts: [], now,
    });
    assert.equal(facts.length, 1);
    return facts[0]!;
}
const check = (...args: Parameters<typeof prepared>) => prepared(...args).values.preparedCheck;
const agent = (text: string, drug: Drug = {}, fileName = spokenFile, quote = text) =>
    reviewAgentFact('therapy', { drugName: 'ramipril', dosage: '5 mg', ...drug }, `Data visita: 20/12/2026\n\n${text}`, quote, fileName)!;
const visit = (text: string, drug: Drug = {}, quote = text) => reviewVisitFact('therapy', { drugName: 'ramipril', dosage: '5 mg', ...drug },
    `Data visita: 2026-12-20\n\n${text}`, quote, spokenFile, [text])!;

for (const [text, dosage = '5 mg', drugName = 'ramipril'] of [
    ['Assume ramipril, 5 mg al mattino.', '5 mg al mattino'], ['Assume ramipril , 5 mg al mattino'], ['Prende il ramipril, 5 mg.'], ['Prosegue ramipril, 5 mg la sera.'],
    ['Continua ramipril, 5 mg due volte al giorno.', '5 mg due volte al giorno'], ['Inizia ramipril, 2,5 mg.', '2,5 mg'], ['Terapia: ramipril, 5 mg al mattino.'], ['Terapia:\nRamipril, 5 mg ogni 12 ore.'],
    ['Ramipril, 5 mg al mattino.'], ['Assume l’insulina glargine, 10 unità a cena.', '10 unità', 'insulina glargine'],
] as const) test('la virgola dopo il farmaco non ferma la dose dettata: ' + text, () => {
    const fact = prepared(text, { drugName, dosage }), recheck = dossierFieldRecheck(new Set()), { units } = splitDossierUnits(text, null);
    assert.deepEqual([fact.values.preparedCheck, fact.negated], ['verified', false]);
    assert.equal(check(text, { drugName, dosage }, letterFile), 'value_missing');
    assert.equal(recheck(fact, text, units, date, spokenFile), fact);
    assert.equal(recheck(fact, text, units, date, letterFile).values.preparedCheck, 'value_missing');
});

for (const [text, dosage = '5 mg', quote = text] of [
    ['Assume enalapril al posto della terapia con ramipril, 5 mg al mattino.'], ['Assume enalapril in sostituzione della cura con ramipril, 5 mg la sera.'], ['Ha iniziato enalapril dopo la terapia con ramipril, 5 mg al mattino.'],
    ['Enalapril ha sostituito la terapia con ramipril, 5 mg al mattino.'], ['Assume enalapril, prima era in terapia con ramipril, 5 mg al mattino.'], ['Assume enalapril invece di ramipril, 5 mg al mattino.'],
    ['Assume ramipril, 5 mg, ramipril 10 mg.'], ['Assume ramipril, 5 mg al mattino e ramipril, 10 mg la sera.'], ['Assume ramipril, 5 mg, bisoprololo 2,5 mg, ramipril 10 mg.'], ['Assume ramipril, 5 mg al mattino e 10 mg la sera.'],
    ['Assume ramipril, 5 mg al mattino, anche dopo cena mezza compressa.'], ['Assume ramipril, 5 mg al mattino, anche dopo il passaggio a mezza compressa.'], ['Assume ramipril, 5 mg, anzi 10 mg.'], ['Assume ramipril, 5 mg, 10 mg.', '10 mg'],
    ['Ha finito la terapia con ramipril, 5 mg.'], ['Ha rifiutato la terapia con ramipril, 5 mg.'], ['Farmaci da evitare: ramipril, 5 mg.'], ['Allergie: ramipril, 5 mg.'], ['Probabilmente assume ramipril, 5 mg.'], ['Non assume ramipril, 5 mg.'],
    ['Assume ramipril, 5 mg al mattino, e bisoprololo, 2,5 mg alla sera.'], ['Assume ramipril, 5 mg di amlodipina.'], ['Assume ramipril, 5 mg amlodipina.'], ['Assume 5 mg ramipril, 10 mg amlodipina.', '10 mg'], ['Assume ramipril, bisoprololo 2,5 mg.', '2,5 mg'],
    ['Assume ramipril, 5 mg?'], ['Assume ramipril,, 5 mg.'], ['Assume ramipril,5 mg.'], ['Assume ramipril,\n5 mg al mattino.'], ['Assume ramipril; 5 mg.'], ['Assume ramipril, <5 mg.'], ['Assume ramipril, 5/10 mg.', '10 mg'], ['Assume ramipril, 5 mg per la pressione.'],
    ['Assume ramipril, 5 mg di amlodipina.', '5 mg', 'Assume ramipril, 5 mg'], ['Assume ramipril, 5 mg\ndi amlodipina.', '5 mg', 'Assume ramipril, 5 mg'], ['Enalapril al posto di\nRamipril, 5 mg al mattino.', '5 mg', 'Ramipril, 5 mg al mattino.'],
    ['Parliamo della madre. Assume ramipril, 5 mg.', '5 mg', 'Assume ramipril, 5 mg.'],
] as const) test('fuori dalla forma intera la dose dopo la virgola resta da verificare: ' + text + ' [' + quote.length + ']', () => {
    for (const fileName of [spokenFile, letterFile]) assert.equal(check(text, { dosage }, fileName, quote), 'value_missing');
});

test('un nome che contiene due farmaci non apre la virgola', () => {
    assert.equal(check('Assume ramipril e bisoprololo, 5 mg.', { drugName: 'ramipril e bisoprololo' }), 'value_missing');
});

for (const text of [
    'Non prende più ramipril 5 mg.', 'Non assume più il ramipril 5 mg', 'Non lo prende più il ramipril 5 mg.', 'Non prende\npiù ramipril 5 mg.', 'Ramipril 5 mg non lo prende più.', 'Il ramipril 5 mg non lo assume più.',
    'Non prende più ramipril 5 mg da ieri.', 'Non prende più ramipril 5 mg da due mesi.', 'Ramipril 5 mg non lo prende più dal mese scorso.', 'Ramipril 5 mg non lo prende più dall’anno scorso.',
]) test('il «non più» detto da solo propone la sospensione: ' + text, () => {
    for (const status of [undefined, 'suspended']) {
        const { values, reviewBlockers, askPhysician } = agent(text, status ? { status } : {});
        assert.deepEqual([values.status, values.documentedSuspension, reviewBlockers, askPhysician], ['suspended', 'true', [], []]);
    }
    assert.deepEqual(agent(text, { status: 'active' }).reviewBlockers, ['Verifica lo stato della terapia nella fonte.']);
    const read = visit(text, { status: 'suspended' });
    assert.deepEqual([read.values.status, read.messages, read.statusMessage, read.reviewBlockers], ['suspended', [], '', []]);
    const kit = prepared(text, { status: 'suspended' }), { units } = splitDossierUnits(text, null);
    assert.equal(dossierFieldRecheck(new Set())(kit, text, units, date, spokenFile), kit);
    assert.deepEqual([kit.values.preparedCheck, kit.negated, kit.values.contextReview], ['verified', false, undefined]);
    assert.equal(check(text, { status: 'active' }), 'status_conflict');
    assert.equal(agent(text, {}, letterFile).values.status, 'active');
    assert.equal(check(text, { status: 'suspended' }, letterFile), 'value_missing');
});

test('la prima frase del dettato si riconosce anche senza la riga vuota dopo la data', () => {
    const source = expandDemoIdentifiers('Codice fiscale paziente: CF_TEST_00000007 \nData   visita:   2026-12-20 \nNon   prende   più   ramipril   5   mg.   Pressione   buona. ');
    const fact = reviewVisitFact('therapy', { drugName: 'ramipril', dosage: '5 mg' }, source, 'Non prende più ramipril 5 mg.', spokenFile, ['Non prende più ramipril 5 mg. Pressione buona.'])!;
    assert.deepEqual([fact.values.status, fact.reviewBlockers, fact.messages], ['suspended', [], []]);
});

test('la nota, che può riportare solo un pezzo di frase, si legge come prima', () => {
    assert.equal(check('Assume ramipril, 5 mg al mattino.', {}, 'nota-visita.pdf'), 'value_missing');
    assert.ok(agent('Non prende più ramipril 5 mg.', {}, 'nota-visita.pdf').reviewBlockers.includes(denial));
});

const alone = 'Non prende più ramipril 5 mg.';
for (const [text, quote = text] of [
    ['Non prende più ramipril 5 mg, prende bisoprololo 2,5 mg.'], ['Non prende più ramipril 5 mg ma 10 mg.'], ['Non prende più ramipril 5 mg e bisoprololo.'], ['Non prende più bisoprololo ma ramipril 5 mg.'], ['Bisoprololo e ramipril 5 mg non lo prende più.'],
    ['Non prende più ramipril 5 mg la sera.'], ['Non prende più ramipril 5 mg due volte al giorno.'], ['Non prende più ramipril 2 compresse.'], ['Non prende più ramipril 5 mg volentieri.'], ['Non prende più ramipril 5 mg?'],
    ['Non prende più ramipril 5 mg dalla prossima settimana.'], ['Dal prossimo mese non prende più ramipril 5 mg.'], ['Non prende più ramipril 5 mg da lunedì.'], ['Non prende più ramipril 5 mg da domani.'], ['Non prende più ramipril 5 mg per passare a dieci.'],
    ['Non prende più ramipril 5 mg perché aumentato.'], ['Probabilmente non prende più ramipril 5 mg.'], ['Da verificare: non prende più ramipril 5 mg.'], ['Dubito che non prende più ramipril 5 mg.'], ['Se non prende più ramipril 5 mg, avvisi.'],
    ['Non è vero che non prende più ramipril 5 mg.'], ['La madre non prende più ramipril 5 mg.'], ['Non prende più ramipril 5 mg\nma lo prende a giorni alterni.', 'Non prende più ramipril 5 mg'], ['Madre:\nNon prende più ramipril 5 mg.', alone],
    ['Parliamo della madre. Non prende più ramipril 5 mg.', alone], ['Parliamo della madre.\n\nNon prende più ramipril 5 mg.', alone], ['Non prende più ramipril 5 mg. Così dice la figlia, ma non è vero.', alone],
] as const) test('il «non più» con altro nella frase resta fermo: ' + text.replaceAll('\n', ' / '), () => {
    const dosage = text.includes('compresse') ? '2 compresse' : '5 mg';
    for (const { reviewBlockers, values } of [agent(text, { dosage }, spokenFile, quote), visit(text, { dosage, status: 'suspended' }, quote)]) {
        assert.notEqual(values.status, 'suspended');
        assert.ok(reviewBlockers.includes(denial));
    }
    assert.match(visit(text, { dosage }, quote).messages.join(' '), /Nel dettato c’è una negazione/);
    const kit = prepared(text, { dosage, status: 'suspended' }, spokenFile, quote);
    assert.deepEqual([kit.values.preparedCheck, kit.negated], ['value_missing', true]);
});

for (const [text, quote = text] of [
    ['Hanno tolto il ramipril 5 mg.'], ['Mi hanno levato il ramipril 5 mg.'], ['Ramipril 5 mg eliminato dal curante.'], ['Hanno tolto il ramipril 5 mg a marzo. Ripreso a maggio.', 'Hanno tolto il ramipril 5 mg a marzo.'], ['Ramipril 5 mg, tolto a gennaio 2027.'],
] as const) test('una rimozione chiede ancora lo stato: ' + text, () => {
    const { values, askPhysician } = agent(text, {}, spokenFile, quote);
    assert.deepEqual([values.status, askPhysician], ['', ['status']]);
    assert.equal(check(text, { status: 'suspended' }, spokenFile, quote), 'value_missing');
});

test('ciò che la frase successiva cambia si legge come dopo «Sospeso» e senza virgola', () => {
    for (const next of ['Ripreso a maggio.', 'Ora prende 10 mg.', 'Anzi no, lo prende ancora.']) {
        const [ended, stopped] = [alone, 'Sospeso ramipril 5 mg.'].map(quote => {
            const text = quote + ' ' + next, read = visit(text, { status: 'suspended' }, quote);
            return [agent(text, {}, spokenFile, quote).values.status, read.messages, read.reviewBlockers, check(text, { status: 'suspended' }, spokenFile, quote)];
        });
        assert.deepEqual(ended, stopped, next);
    }
    for (const quote of ['Assume ramipril, 5 mg.', 'Assume ramipril 5 mg.']) assert.equal(check(quote + ' Anzi 10 mg.', {}, spokenFile, quote), 'verified');
});

test('le diagnosi e le allergie negate restano ferme', () => {
    for (const [kind, values, text] of [
        ['diagnosis', { description: 'ipertensione arteriosa', drugName: 'ipertensione arteriosa' }, 'Non assume più ipertensione arteriosa.'],
        ['allergy', { substance: 'penicillina', drugName: 'penicillina' }, 'Non prende più penicillina.'],
    ] as const) assert.ok(reviewAgentFact(kind, values, text, text, spokenFile)!.reviewBlockers.includes('Controlla a chi si riferisce il passaggio.'), text);
});

test('il controllo del kit accetta la voce dettata con la virgola e la sospensione', () => {
    const verify = (transcript: string, values: Drug) => {
        const text = `Codice fiscale paziente: ${cf}\nData visita: ${date}\n\n${transcript}`, sha256 = createHash('sha256').update(text).digest('hex');
        const extraction = { schema: 'mediflow.dossier_prepared_extraction.v1', sources: [{ sha256, fileName: spokenFile, patient: { taxCode: cf },
            documentDate: date, facts: [{ kind: 'therapy', values, quote: transcript }], coverage: { pages: 1, complete: true } }] };
        const run = spawnSync(process.execPath, ['scripts/run-strip-types.mjs', 'plugins/mediflow-ambulatorio/verify.mjs'],
            { input: JSON.stringify({ cf, extraction, files: [{ sha256, text }], physicianCodes: [], transcript }), encoding: 'utf8' });
        return run.stdout.trim();
    };
    const accepted = JSON.stringify({ verified: 1, approximate: 0, rifiutati: 0, motivi: [] });
    assert.equal(verify('Assume ramipril, 5 mg al mattino.', { drugName: 'ramipril', dosage: '5 mg al mattino', status: 'active' }), accepted);
    assert.equal(verify('Non prende più ramipril 5 mg.', { drugName: 'ramipril', dosage: '5 mg', status: 'suspended' }), accepted);
    assert.match(verify('Assume ramipril, 5 mg di amlodipina.', { drugName: 'ramipril', dosage: '5 mg', status: 'active' }), /"rifiutati":1/);
    assert.match(verify('Non prende più ramipril 5 mg.', { drugName: 'ramipril', dosage: '5 mg', status: 'active' }), /"rifiutati":1/);
});

const grams = 'Dose in grammi insolita: controlla se erano milligrammi.';
const held = (text: string, drug: Drug) => [
    ...[spokenFile, letterFile, 'nota-visita.pdf'].map(file => agent(text, drug, file).blockers),
    visit(text, drug).messages, dossierFactBlockers(prepared(text, drug)), dossierFactBlockers(prepared(text, drug, letterFile)),
].map(list => list.includes(grams));

for (const dosage of ['5.000 grammi', '5.000 grammi al mattino', '5000 grammi', '3.000 g', '3.000g', '3.000 gr', '3.000 GRAMMI', '50.000 grammi', '1.000 grammo', '1.000.000 g', '5 000 grammi', '101 g', '100,5 grammi', '1.000,5 g'])
    for (const comma of ['', ',']) test(`dose in grammi insolita: ramipril${comma} ${dosage}`, () => {
        assert.deepEqual(held(`Prosegue ramipril${comma} ${dosage}.`, { dosage }), Array(6).fill(true));
    });

for (const dosage of ['1 g', '1.000 mg', '1,5 grammi', '1.5 g', '100 g', '100 grammi', '0.500 g', '0,125 g', '1000 mg', '5.000 UI', '500 mcg', '5 mg per 120 gg', '1 g 3 volte al giorno'])
    test(`dose ordinaria: ramipril ${dosage}`, () => {
        assert.deepEqual(held(`Prosegue ramipril ${dosage}.`, { dosage }), Array(6).fill(false));
    });

test('la dose in grammi insolita si legge anche nel nome del farmaco e nella sospensione', () => {
    assert.ok(held('Prosegue ramipril 5.000 grammi.', { drugName: 'ramipril 5.000 grammi', dosage: '' }).every(Boolean));
    assert.ok(held('Sospeso ramipril 5.000 grammi.', { dosage: '5.000 grammi', status: 'suspended' }).every(Boolean));
    assert.ok(!held('Sospeso ramipril.', { dosage: '', status: 'suspended' }).some(Boolean));
});

test('la dose in grammi insolita non riguarda gli esami', () => {
    const fact: DossierFact = { ...prepared('Prosegue ramipril 5.000 grammi.', { dosage: '5.000 grammi' }), kind: 'observation', values: { display: 'Diuresi', value: '5.000', unit: 'g', dosage: '5.000 g' } };
    assert.ok(!dossierFactBlockers(fact).includes(grams));
});

test('nel documento la dose in grammi insolita passa solo con la decisione sul singolo fatto', () => {
    const fact = prepared('Prosegue ramipril 5.000 grammi.', { dosage: '5.000 grammi' }, letterFile);
    const bulk: DossierFact = { ...fact, decision: 'accepted', decidedBy: 'accept_verified' };
    assert.equal(preparedFactEligible(fact, new Set()), false);
    assert.equal(preparedFactEligible(prepared('Prosegue ramipril 5 mg.', {}, letterFile), new Set()), true);
    assert.ok(dossierFactBlockers(bulk).includes(grams));
    assert.ok(!dossierFactBlockers(decideByPhysician(bulk, 'accepted')).includes(grams));
    assert.ok(!dossierFactBlockers({ ...fact, values: { ...fact.values, dosage: '5 mg' } }).includes(grams));
});
