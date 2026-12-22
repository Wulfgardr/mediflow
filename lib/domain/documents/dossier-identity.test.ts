import assert from 'node:assert/strict';
import test from 'node:test';
import { isValidItalianTaxCode } from '../../patient-identity';
import { findTaxCodeNames, findTaxCodePassage, proposeSpokenIdentityFields } from './dossier-identity';

const xdemo = 'CF_TEST_00000007';
const dictated = (text: string) => [{ document: null, text }];
const taxCode = (body: string) => {
    const code = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => body + letter).find(isValidItalianTaxCode);
    assert.ok(code);
    return code;
};
const names = (text: string, code = xdemo) => findTaxCodeNames(dictated(text), code).map(({ firstName, lastName }) => [firstName, lastName]);

test('trova il nome senza etichette, in ogni ordine, con la frase da cui viene', () => {
    for (const text of ['Buongiorno, visito il signor Xdemo Zcase, accompagnato dalla moglie Xone Zsample.', 'ZCASE XDEMO\nReferto', 'Zcase, Xdemo',
        'Cognome: ZCASE\nNome: XDEMO\nData di nascita: 01/01/1980', 'Nome Xdemo Cognome Zcase', 'Cognome e nome: Zcase Xdemo Nato il 01/01/1980']) {
        assert.deepEqual(names(text), [['Xdemo', 'Zcase']], text);
    }
    const [found] = findTaxCodeNames([{ document: 'referto.pdf', text: 'Referto.\nPaziente ZCASE XDEMO di anni 46.\nAltro.' }], xdemo);
    assert.deepEqual(found?.passage, { document: 'referto.pdf', text: 'Referto.\nPaziente ZCASE XDEMO di anni 46.', relative: false });
});

test('la figlia o il papà restano una scelta con avviso, mai un nome certo', () => {
    for (const [text, firstName] of [
        ['È qui la figlia, la signora Xdema Zcase.', 'Xdema'],
        ['Risponde Xdema Zcase, figlia del paziente.', 'Xdema'],
        ['La figlia si chiama Xdema Zcase.', 'Xdema'],
        ['Figlia Xdema Zcase presente.', 'Xdema'],
        ['Il paziente è accompagnato dal papà Xdemo Zcase.', 'Xdemo'],
        ['È qui la figlia. Si chiama Xdema Zcase.', 'Xdema'],
        ['È accompagnato da Xdema Zcase.', 'Xdema'],
    ] as const) {
        const [option, ...others] = findTaxCodeNames(dictated(text), xdemo);
        assert.deepEqual([option?.firstName, option?.lastName, option?.passage.relative, others.length], [firstName, 'Zcase', true, 0], text);
    }
    assert.deepEqual(names('Paziente Xdemo Zcase. In sala c’è Xdema Zcase.'), [['Xdemo', 'Zcase'], ['Xdema', 'Zcase']]);
    assert.equal(findTaxCodeNames(dictated('Visito Xdemo Zcase. La figlia riferisce dolore.'), xdemo)[0]?.passage.relative, false);
    assert.equal(findTaxCodeNames(dictated('Visito Xalphà D’Ztest.'), 'CF_TEST_00000088')[0]?.passage.relative, false);
});

test('una seconda frase che nomina un familiare prevale sulla prima', () => {
    const [found] = findTaxCodeNames(dictated('Xdema Zcase in sala.\nPoi parla.\nLa figlia Xdema Zcase riferisce.'), xdemo);
    assert.equal(found?.passage.relative, true);
    assert.match(found.passage.text, /La figlia Xdema Zcase/u);
});

test('il codice fiscale non produce mai un nome', () => {
    for (const text of ['XDEMO CF_TEST_00000007', xdemo, 'XDEMO CF_ESEMPIO_019', 'CF_ESEMPIO_015', 'Codice ZCS XDM 80A01', 'XDEMO CF_ESEMPIO_021', 'ZCSXDM Xdemo']) {
        assert.deepEqual(names(text), [], text);
    }
    assert.deepEqual(names('Codice CF_ESEMPIO_036', taxCode('CF_TEST_0000165')), []);
    assert.deepEqual(names('Paziente Qaa Qee', taxCode('CF_TEST_0000165')), [['Qaa', 'Qee']]);
    for (const [text, body] of [['CF_ESEMPIO_039', 'CF_TEST_0000160'], ['CF_ESEMPIO_009', 'CF_TEST_0000154'],
        ['CF_ESEMPIO_039', 'CF_TEST_0000155'], ['CF_ESEMPIO_041', 'CF_TEST_0000155'],
        ['CF_ESEMPIO_038', 'CF_ESEMPIO_042'], ['CF_ESEMPIO_040', 'CF_ESEMPIO_042']] as const) {
        const code = taxCode(body);
        assert.deepEqual(names(`Codice fiscale ${text} ${code.at(-1)}.`, code), [], `${text} / ${body}`);
    }
    assert.deepEqual(names('Visito Qai Pin 84 anni, stabile.', taxCode('CF_TEST_0000162')), [['Qai', 'Pin']]);
    assert.deepEqual(names('Paziente Xdata Casoy'), []);
    assert.deepEqual(names('visito xdemo zcase'), []);
});

test('le parole con la maiuscola che continuano il nome si vedono tutte', () => {
    assert.deepEqual(names('Visito Zcase Xdemo Xunit, stabile.'), [['Xdemo Xunit', 'Zcase']]);
    assert.deepEqual(names('Visito Xdemo Xunit Zcase.'), [['Xdemo Xunit', 'Zcase']]);
    assert.deepEqual(names('Visito Xdemo Zcase Zsample.'), [['Xdemo', 'Zcase Zsample']]);
    assert.deepEqual(names('Visito Zcase Zsample Xdemo.'), [['Xdemo', 'Zcase Zsample']]);
    assert.deepEqual(names('Cognome: DE XSET\nNome: XALPHÀ', taxCode('CF_TEST_0000153')), [['Xalphà', 'De Xset']]);
    assert.deepEqual(names('Visito Xone Xdema D’Ztest.', taxCode('CF_TEST_0000151')), [['Xone Xdema', 'D’Ztest']]);
    assert.deepEqual(names("ZCASE XALPHA'", taxCode('CF_TEST_0000168')), [["Xalpha'", 'Zcase']]);
});

test('la frase del codice fiscale si trova anche dettata a gruppi e segnala il familiare', () => {
    assert.deepEqual(findTaxCodePassage(dictated('Visita. Codice fiscale della figlia CF_ESEMPIO_015.'), xdemo),
        { document: null, text: 'Visita. Codice fiscale della figlia CF_ESEMPIO_015.', relative: true });
    assert.equal(findTaxCodePassage(dictated('La figlia ha CF_ESEMPIO_017.'), xdemo)?.relative, true);
    assert.equal(findTaxCodePassage(dictated('Paziente cf_test_00000007.'), xdemo)?.relative, false);
    assert.equal(findTaxCodePassage(dictated('Paziente XCF_TEST_00000007.'), xdemo), undefined);
    assert.equal(findTaxCodePassage(dictated('Nessun codice.'), xdemo), undefined);
});

test('un testo lungo e tutto maiuscolo si legge in tempi brevi', () => {
    const line = 'REFERTO DI LABORATORIO ANALISI CLINICHE ESAME EMOCROMO CON FORMULA LEUCOCITARIA COMPLETA\n';
    const started = performance.now();
    assert.deepEqual(names(line.repeat(4000) + 'ZCASE XDEMO'), [['Xdemo', 'Zcase']]);
    assert.ok(performance.now() - started < 2000);
});

test('la frase che nomina il papà non propone il suo nome nel dettato', () => {
    assert.deepEqual(proposeSpokenIdentityFields('Il papà si chiama Xdemo Zcase.', null), []);
    assert.deepEqual(proposeSpokenIdentityFields('Accompagna il papà. Nome Xdemo, cognome Zcase.', null), []);
});

test('chi accompagna o è di famiglia, anche al plurale, non presta il nome al paziente', () => {
    const relatives = ['la moglie', 'il marito', 'i mariti', 'il figlio', 'la figlia', 'i figli', 'le figlie', 'la madre', 'il padre', 'la mamma', 'il papà', 'i genitori',
        'il fratello', 'i fratelli', 'la sorella', 'le sorelle', 'il nonno', 'la nonna', 'i nonni', 'lo zio', 'la zia', 'il nipote', 'i nipoti', 'il cugino', 'la cugina', 'i cugini',
        'il compagno', 'la compagna', 'il fidanzato', 'la fidanzata', 'il suocero', 'la suocera', 'il cognato', 'la cognata', 'il genero', 'la nuora', 'la badante',
        'il vicino', 'la vicina', 'l’amico', 'l’amica', 'il parente', 'i parenti'];
    for (const person of relatives) {
        assert.deepEqual(proposeSpokenIdentityFields(`Visita con ${person}. Nome Xlist, cognome Casoy.`, null), [], person);
    }
    for (const person of [...relatives, 'il tutore', 'la tutrice']) {
        assert.equal(findTaxCodeNames(dictated(`È qui con ${person}, Xdema Zcase.`), xdemo)[0]?.passage.relative, true, person);
        assert.equal(findTaxCodePassage(dictated(`Il codice fiscale di chi è qui, ${person}, è ${xdemo}.`), xdemo)?.relative, true, person);
    }
});
