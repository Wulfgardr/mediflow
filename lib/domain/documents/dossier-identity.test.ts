import { demoIdentifier, expandDemoIdentifiers } from '../../fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { isValidItalianTaxCode } from '../../patient-identity';
import { findSpokenBirths, findSpokenNames, findTaxCodeNames, findTaxCodePassage, findWrittenTaxCodes, proposeSpokenIdentityFields, spokenPerson } from './dossier-identity';

const genericCode = demoIdentifier(176);
const dictated = (text: string) => [{ document: null, text }];
const taxCode = (body: string) => {
    const code = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => body + letter).find(isValidItalianTaxCode);
    assert.ok(code);
    return code;
};
function grouped(code: string, separator = ' ') {
    return [code.slice(0, 3), code.slice(3, 6), code.slice(6, 11), code.slice(11)].join(separator);
}
function spokenIdentifier(code: string, year = 'ottanta') {
    const digits = ['zero', 'uno', 'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove'];
    const tail = [...code.slice(8)].map(token => digits[Number(token)] ?? token).join(' ');
    return [code.slice(0, 3), code.slice(3, 6), year, tail].join(' ');
}
const names = (text: string, code = genericCode) => findTaxCodeNames(dictated(text), code).map(({ firstName, lastName }) => [firstName, lastName]);

test('trova il nome senza etichette, in ogni ordine, con la frase da cui viene', () => {
    for (const text of ['Buongiorno, visito il signor Generico Esempio, accompagnato dalla moglie Xone Zsample.', 'ESEMPIO GENERICO\nReferto', 'Esempio, Generico',
        'Cognome: ESEMPIO\nNome: GENERICO\nData di nascita: 01/01/1980', 'Nome Generico Cognome Esempio', 'Cognome e nome: Esempio Generico Nato il 01/01/1980']) {
        assert.deepEqual(names(text), [['Generico', 'Esempio']], text);
    }
    const [found] = findTaxCodeNames([{ document: 'referto.pdf', text: 'Referto.\nPaziente ESEMPIO GENERICO di anni 46.\nAltro.' }], genericCode);
    assert.deepEqual(found?.passage, { document: 'referto.pdf', text: 'Referto.\nPaziente ESEMPIO GENERICO di anni 46.', relative: false });
});

test('la figlia o il papà restano una scelta con avviso, mai un nome certo', () => {
    for (const [text, firstName] of [
        ['È qui la figlia, la signora Generica Esempio.', 'Generica'],
        ['Risponde Generica Esempio, figlia del paziente.', 'Generica'],
        ['La figlia si chiama Generica Esempio.', 'Generica'],
        ['Figlia Generica Esempio presente.', 'Generica'],
        ['Il paziente è accompagnato dal papà Generico Esempio.', 'Generico'],
        ['È qui la figlia. Si chiama Generica Esempio.', 'Generica'],
        ['È accompagnato da Generica Esempio.', 'Generica'],
    ] as const) {
        const [option, ...others] = findTaxCodeNames(dictated(text), genericCode);
        assert.deepEqual([option?.firstName, option?.lastName, option?.passage.relative, others.length], [firstName, 'Esempio', true, 0], text);
    }
    assert.deepEqual(names('Paziente Generico Esempio. In sala c’è Generica Esempio.'), [['Generico', 'Esempio'], ['Generica', 'Esempio']]);
    assert.equal(findTaxCodeNames(dictated('Visito Generico Esempio. La figlia riferisce dolore.'), genericCode)[0]?.passage.relative, false);
    assert.equal(findTaxCodeNames(dictated('Visito Xalphà D’Ztest.'), demoIdentifier(88))[0]?.passage.relative, false);
});

test('una seconda frase che nomina un familiare prevale sulla prima', () => {
    const [found] = findTaxCodeNames(dictated('Generica Esempio in sala.\nPoi parla.\nLa figlia Generica Esempio riferisce.'), genericCode);
    assert.equal(found?.passage.relative, true);
    assert.match(found.passage.text, /La figlia Generica Esempio/u);
});

test('il codice fiscale non produce mai un nome', () => {
    for (const text of [expandDemoIdentifiers('GENERICO CF_TEST_00000176'), genericCode, `GENERICO ${genericCode.slice(0, 6)} ${genericCode.slice(6, 11)} ${genericCode.slice(11)}`, `${grouped(genericCode)}`, 'Codice SMP GRC 80A01', `GENERICO ${genericCode.slice(0, 6)}, ${genericCode.slice(6)}`, 'SMPGRC Generico']) {
        assert.deepEqual(names(text), [], text);
    }
    assert.deepEqual(names(`Codice ${grouped(taxCode(demoIdentifier(165)))}`, taxCode(demoIdentifier(165))), []);
    assert.deepEqual(names('Paziente Qaa Qee', taxCode(demoIdentifier(165))), [['Qaa', 'Qee']]);
    const [row, reversed, other] = [demoIdentifier(155), demoIdentifier(154), demoIdentifier(160)];
    const variant = row.replace('80A', '8LA');
    const spaced = (body: string) => [body.slice(0, 3), body.slice(3, 6), ...body.slice(6)].join(' ');
    const fields = (body: string) => grouped(body).replace('80A01 X', '80 A 01 X ');
    for (const [text, body] of [[fields(row), other], [spaced(reversed).replace(/^(...)( )(...)( )/u, '$1,$2$3,$4'), reversed],
        [fields(row), row], [spokenIdentifier(row, 'otto zero'), row],
        [spaced(variant), variant], [spokenIdentifier(variant, 'otto L'), variant]] as const) {
        const code = taxCode(body);
        assert.deepEqual(names(`Codice fiscale ${text} ${code.at(-1)}.`, code), [], `${text} / ${body}`);
    }
    assert.deepEqual(names('Visito Qai Pin 84 anni, stabile.', taxCode(demoIdentifier(162))), [['Qai', 'Pin']]);
    assert.deepEqual(names('Paziente Xdata Casoy'), []);
    assert.deepEqual(names('visito genericCode zcase'), []);
});

test('le sei lettere del codice dettato con i numeri a parole, compitate o spezzate non sono un nome', () => {
    const qaa = taxCode(demoIdentifier(165)), mra = taxCode(demoIdentifier(160));
    for (const text of [`Codice fiscale ${spokenIdentifier(taxCode(demoIdentifier(165)))}.`, `${spokenIdentifier(qaa).toLowerCase().replace(/\b\w/gu, letter => letter.toUpperCase())}.`, `${spokenIdentifier(qaa).toLowerCase()}.`,
        'QEE QAA ottanta cinque A zero uno.', 'QEE QAA ottantacinque D quarantuno.', 'QEE, QAA, ottanta, A, zero uno.', 'QEE QAA otto zero A zero uno.', 'QEE QAA ottanta A come Ancona zero uno.',
        'QEE QAA ottanta acca zero uno.', 'QEE QAA 80 A come Ancona 01 X 000.', 'QEE QAA. Ottanta A zero uno.', 'QEE QAA ottanta. A zero uno.', 'Codice fiscale QEE\nXAU ottanta A zero uno.',
        'Il codice fiscale è QEE QAA. Poi ottanta A zero uno.', 'Il codice comincia per QEE QAA.', `Codice fiscale ${grouped(qaa).replace('80A01', '80 A 1').replace(/X(\d{3})([A-Z])$/u, 'X $1 $2')}.`, 'Z-E-U X-A-U ottanta A zero uno.', 'Z E U X A U ottanta A zero uno.',
        'QEE QAA diciassette A zero uno.', 'QEE QAA ottanta A diciotto.', 'QEE QAA ottanta A diciannove.']) {
        assert.deepEqual(names(text, qaa), [], text);
    }
    for (const month of ['bi', 'ci', 'di', 'pi', 'ti', 'elle', 'emme', 'erre', 'esse']) assert.deepEqual(names(`Qee Qaa ottanta ${month} zero uno.`, qaa), [], month);
    assert.deepEqual(names('Paziente Qaa, codice QEE QAA ottanta A zero uno.', qaa), []);
    for (const text of ['Generico Zcsxdm ottanta A zero uno.', 'Generico Zcs-Xdm ottanta A zero uno.', 'GENERICO Z-C-S-X-D-M ottanta A zero uno.', 'Esempio X-D-M ottanta.']) assert.deepEqual(names(text), [], text);
    for (const text of ['GENERICO ZRW XDM ottanta A zero uno.', 'Codice ZRW XDM.']) assert.deepEqual(names(text, mra), [], text);
});

test('le sei lettere nell’ordine del codice non sono un nome se il testo nomina un codice', () => {
    const qaa = taxCode(demoIdentifier(163)), mra = taxCode(demoIdentifier(160));
    for (const text of ['Il codice fiscale è questo. Qee Qaa, anno ottantadue, mese bi, giorno dodici.', 'Il codice fiscale del signore è questo. Qee Qaa, anno ottantadue.',
        'Ecco il codice, lo leggo dalla tessera sanitaria che mi porge adesso: Qee Qaa, anno ottantadue.', 'CF.\nZeu Qaa, anno ottantadue.', 'C.F. Qee Qaa, anno ottantadue.', 'C. F. Qee Qaa, anno ottantadue.', 'Il C.F. è questo. Qee Qaa, anno ottantadue.',
        `Il codice fiscale, che leggo dalla tessera${' portata oggi dal signore e molto sbiadita'.repeat(8)}, è il seguente: Qee Qaa, anno ottantadue.`, `Paziente: Qee Qaa. Codice fiscale ${spokenIdentifier(taxCode(demoIdentifier(165)))}.`, 'Qee Qaa, anno ottantadue: questo è il codice.', `Qee Qaa, anno ottantadue.${' Racconta la giornata.'.repeat(20)} Questo è il codice.`, 'C.\nF. Qee Qaa, anno ottantadue.',
        'Codice fiscale paziente: Qee Qaa, anno ottantadue.', `Codice fiscale ${qaa} Cognome e nome QEE QAA`, `Codice fiscale del signor Qee Qaa: ${qaa}`]) assert.deepEqual(names(text, qaa), [], text);
    assert.deepEqual(names('Il codice fiscale è questo. Zrw Xdm, anno ottanta, mese a, giorno uno.', mra), []);
    assert.deepEqual(names('Il codice fiscale è questo. Qee Qaa, anno ottantadue. Qaa Qee è il paziente.', qaa), [['Qaa', 'Qee']]);
});

test('chi si chiama con le stesse lettere del codice resta trovabile altrove nel testo', () => {
    const qaa = taxCode(demoIdentifier(165));
    for (const text of ['Codice fiscale QEE QAA ottanta A zero uno. Visito Qaa Qee, ottanta anni.', 'Visito Qee Qaa, ottanta anni.', 'Qee Qaa ha due figli.', 'Qee Qaa, tre giorni di febbre.', 'QEE QAA 01/01/1980 M',
        'QEE QAA 46 anni', 'Codice fiscale: Cognome QEE Nome QAA']) {
        assert.deepEqual(names(text, qaa), [['Qaa', 'Qee']], text);
    }
    for (const text of ['Codice fiscale di Generico Esempio: SMP GRC ottanta A zero uno.', 'Codice fiscale Esempio Generico SMPGRC ottanta A zero uno.']) assert.deepEqual(names(text), [['Generico', 'Esempio']], text);
});

test('le parole con la maiuscola che continuano il nome si vedono tutte', () => {
    assert.deepEqual(names('Visito Esempio Generico Prova, stabile.'), [['Generico Prova', 'Esempio']]);
    assert.deepEqual(names('Visito Generico Prova Esempio.'), [['Generico Prova', 'Esempio']]);
    assert.deepEqual(names('Visito Generico Esempio Prova.'), [['Generico', 'Esempio Prova']]);
    assert.deepEqual(names('Visito Esempio Prova Generico.'), [['Generico', 'Esempio Prova']]);
    assert.deepEqual(names('Cognome: DE XSET\nNome: XALPHÀ', taxCode(demoIdentifier(153))), [['Xalphà', 'De Xset']]);
    assert.deepEqual(names('Visito Demo Generica D’Esempio.', taxCode(demoIdentifier(177))), [['Demo Generica', 'D’Esempio']]);
    assert.deepEqual(names("ESEMPIO XALPHA'", taxCode(demoIdentifier(178))), [["Xalpha'", 'Esempio']]);
});

test('la frase del codice fiscale si trova anche dettata a gruppi e segnala il familiare', () => {
    assert.deepEqual(findTaxCodePassage(dictated(`Visita. Codice fiscale della figlia ${grouped(genericCode)}.`), genericCode),
        { document: null, text: `Visita. Codice fiscale della figlia ${grouped(genericCode)}.`, relative: true });
    assert.equal(findTaxCodePassage(dictated(`La figlia ha ${spokenIdentifier(genericCode, 'otto zero')}.`), genericCode)?.relative, true);
    assert.equal(findTaxCodePassage(dictated(expandDemoIdentifiers('Paziente cf_test_00000176.')), genericCode)?.relative, false);
    assert.equal(findTaxCodePassage(dictated(expandDemoIdentifiers('Paziente XCF_TEST_00000176.')), genericCode), undefined);
    assert.equal(findTaxCodePassage(dictated('Nessun codice.'), genericCode), undefined);
});

test('un testo lungo e tutto maiuscolo si legge in tempi brevi', () => {
    const line = 'REFERTO DI LABORATORIO ANALISI CLINICHE ESAME EMOCROMO CON FORMULA LEUCOCITARIA COMPLETA\n';
    const started = performance.now();
    assert.deepEqual(names(line.repeat(4000) + 'ESEMPIO GENERICO'), [['Generico', 'Esempio']]);
    assert.ok(performance.now() - started < 2000);
});

test('la frase che nomina il papà non propone il suo nome nel dettato', () => {
    assert.deepEqual(proposeSpokenIdentityFields('Il papà si chiama Generico Esempio.', null), []);
    assert.deepEqual(proposeSpokenIdentityFields('Accompagna il papà. Nome Generico, cognome Esempio.', null), []);
});

test('chi accompagna o è di famiglia, anche al plurale, non presta il nome al paziente', () => {
    const relatives = ['la moglie', 'il marito', 'i mariti', 'il figlio', 'la figlia', 'i figli', 'le figlie', 'la madre', 'il padre', 'la mamma', 'il papà', 'i genitori',
        'il fratello', 'i fratelli', 'la sorella', 'le sorelle', 'il nonno', 'la nonna', 'i nonni', 'lo zio', 'la zia', 'il nipote', 'i nipoti', 'il cugino', 'la cugina', 'i cugini',
        'il compagno', 'la compagna', 'il fidanzato', 'la fidanzata', 'il suocero', 'la suocera', 'il cognato', 'la cognata', 'il genero', 'la nuora', 'la badante',
        'il vicino', 'la vicina', 'l’amico', 'l’amica', 'il parente', 'i parenti'];
    for (const person of relatives) {
        assert.deepEqual(proposeSpokenIdentityFields(`Visita con ${person}. Nome Caso, cognome Prova.`, null), [], person);
    }
    for (const person of [...relatives, 'il tutore', 'la tutrice']) {
        assert.equal(findTaxCodeNames(dictated(`È qui con ${person}, Generica Esempio.`), genericCode)[0]?.passage.relative, true, person);
        assert.equal(findTaxCodePassage(dictated(`Il codice fiscale di chi è qui, ${person}, è ${genericCode}.`), genericCode)?.relative, true, person);
    }
});

test('senza codice il nome dettato si legge dalla sua frase e dice se c’è un familiare', () => {
    const read = (text: string) => findSpokenNames(dictated(text)).map(({ name, passage }) => [name, passage.text, passage.relative]);
    for (const [text, name, relative] of [
        ['Paziente Generico Esempio, settanta anni.', 'Generico Esempio', false],
        ['Visito il signor Demo Tëst, turista.', 'Demo Tëst', false],
        ['Neonato Caso Prova, quattro giorni.', 'Caso Prova', false],
        ['È qui la figlia, la signora Generica Esempio.', 'Generica Esempio', true],
        ['La sig.ra Demo Generica D’Esempio riferisce tosse.', 'Demo Generica D’Esempio', false],
        ['Buongiorno, mi chiamo ESEMPIO PROVA.', 'Esempio Prova', false],
        ['Nome: Test, cognome: Numero.', 'Test Numero', false],
        ['Paziente Demo Esempio.', 'Demo Esempio', false],
    ] as const) assert.deepEqual(read(text), [[name, text, relative]], text);
    assert.deepEqual(read('Paziente: Buongiorno dottore. Ho la tosse. La paziente sta meglio. Visita di controllo.'), []);
    for (const doctor of ['Dottor', 'Dottore', 'Dottoressa', 'Dott.', 'Dott.ssa']) assert.deepEqual(read(`Buongiorno, sono ${doctor} Prova.`), [], doctor);
    assert.deepEqual(read('Il signor Esempio Nato a Milano.'), [['Esempio', 'Il signor Esempio Nato a Milano.', false]]);
    for (const next of ['', ' La figlia riferisce tosse. Torace libero.']) assert.deepEqual(read(`Paziente Generico Esempio.${next} Il signor Generico Esempio è con la moglie.`).map(([name, , relative]) => [name, relative]), [['Generico Esempio', true]]);
    assert.deepEqual(findSpokenNames([{ document: 'Nota', text: 'Assistita Demo Prova.' }]).map(({ passage }) => passage.document), ['Nota']);
});

test('nome e cognome si propongono solo da un nome intero e mai da una frase con un familiare', () => {
    const read = (text: string) => findSpokenNames(dictated(text)).map(spokenPerson);
    for (const [text, firstName, lastName] of [['Paziente Generico Esempio.', 'Generico', 'Esempio'], ['La signora Demo Generica D’Esempio ha tosse.', 'Demo Generica', 'D’Esempio'],
        ['Visito Test De Caso.', 'Test', 'De Caso'], ['Paziente Demo Di San Esempio.', 'Demo Di San', 'Esempio'], ['Paziente Di Esempio.', 'Di', 'Esempio']] as const)
        assert.deepEqual(read(text), [{ firstName, lastName }], text);
    for (const text of ['Il signor Esempio ha tosse.', 'È qui la figlia, la signora Generica Esempio.', 'Il signor Generico Esempio, accompagnato dalla badante.']) assert.deepEqual(read(text), [undefined], text);
});

test('chi accompagna toglie il nome e la nascita solo dalla stessa frase o da quella prima, e un neonato resta il paziente della sua frase', () => {
    const read = (text: string) => [findSpokenNames(dictated(text)).map(name => [name.name, Boolean(spokenPerson(name)), name.passage.relative, name.passage.text]), findSpokenBirths(dictated(text)).length];
    for (const [text, name, relative] of [['Paziente Generico Esempio, nato il 3 marzo 1950. La figlia riferisce tosse.', 'Generico Esempio', 'after'], ['Sono Demo Prova, nata il 3 marzo 1985. Porto la bambina.', 'Demo Prova', 'after'],
        ['La signora Demo Prova, nata il 3 marzo 1985, tiene in braccio il neonato.', 'Demo Prova', true], ['È l’amministratore di sostegno. Il signor Due Prova, nato il 3 marzo 1950.', 'Due Prova', true],
        ['Il signor Due Prova, nato il 3 marzo 1950. È l’amministratore di sostegno.', 'Due Prova', 'after']] as const) assert.deepEqual(read(text), [[[name, relative === 'after', relative, text]], Number(relative === 'after')], text);
    for (const text of ['Neonato Uno Prova, nato il 3 dicembre 2026. Il neonato pesa tre chili.', 'Il bambino si chiama Uno Prova, nato il 3 marzo 2020. Il bambino ha tosse.', 'Paziente Uno Prova, nato il 3 marzo 1950. Tosse. La figlia chiama domani.'])
        assert.deepEqual([read(text)[1], findSpokenNames(dictated(text)).map(spokenPerson)], [1, [{ firstName: 'Uno', lastName: 'Prova' }]], text);
});

test('chi parla o viene nominato come accompagnatore porta sempre l’avviso, il linguaggio del referto no', () => {
    const read = (text: string) => findSpokenNames(dictated(text))[0]?.passage.relative;
    for (const [text, relative] of [['Accompagno il signor Alfa Prova.', true], ['Sono Alfa Prova. Accompagno il signor Beta Prova.', 'after'], ['La signora Alfa Prova accompagna Beta.', true], ['Sono Alfa Prova. Lo assisto da un anno.', 'after'],
        ['Sono Alfa Prova, curatore.', true], ['Sono Alfa Prova, la curatrice.', true], ['La signora Alfa Prova, assistente sociale, riferisce tosse.', true], ['Sono Alfa Prova. Porto i bambini.', 'after'], ['Sono Alfa Prova. Porto la bimba.', 'after'],
        ['Sono Alfa Prova. Porto i gemelli.', 'after'], ['Sono Alfa Prova. Ho portato i miei due gemelli.', 'after'], ['Sono Alfa Prova. Porto i neonati.', 'after'],
        ['Paziente Alfa Prova. Dolore che si accompagna a nausea.', false], ['Paziente Alfa Prova. Ha l’accompagno.', false], ['Paziente Alfa Prova. Domanda di accompagno.', false], ['Paziente Alfa Prova. Indennità di accompagnamento.', false],
        ['Paziente Alfa Prova. Dolore ai gemelli.', false], ['Paziente Alfa Prova. Un piccolo nodulo.', false]] as const) assert.equal(read(text), relative, text);
});

test('se la nascita detta nella frase dopo il nome ha l’avviso, lo ha anche il nome', () => {
    const read = (text: string) => [findSpokenNames(dictated(text)), findSpokenBirths(dictated(text))].map(found => found.map(({ passage }) => passage.relative));
    for (const birth of ['Nata il 3 marzo 1985', 'Sono nata il 3 marzo 1985', 'È nata nel 1985', 'Data di nascita 03/03/1985', 'Classe 1985']) {
        assert.deepEqual(read(`Sono Alfa Prova. ${birth}. Porto la bambina.`), [['after'], ['after']], birth);
        assert.deepEqual(read(`Sono Alfa Prova. ${birth}. Tosse. La figlia chiama domani.`), [[false], [false]], birth);
    }
    assert.equal(findSpokenNames(dictated('Sono Alfa Prova. Nata il 3 marzo 1985. Porto la bambina.'))[0]?.passage.text, 'Sono Alfa Prova. Nata il 3 marzo 1985. Porto la bambina.');
});

test('il cognome D’Ztest non è un amico, l’amico sì', () => {
    const read = (text: string) => findSpokenNames(dictated(text)).map(({ passage }) => passage.relative);
    for (const apostrophe of ["'", '’', 'ʼ']) {
        assert.deepEqual(read(`Paziente Xalphà D${apostrophe}Ztest. Il signor D${apostrophe}Ztest ha tosse.`), [false, false], apostrophe);
        for (const article of ['L', 'Un', 'Dell']) assert.deepEqual(read(`Paziente Alfa Prova. ${article}${apostrophe}amica riferisce tosse.`), ['after'], article + apostrophe);
    }
});

test('una nascita detta con un anno prima del 1850 non si propone', () => {
    const read = (text: string) => findSpokenBirths(dictated(text)).map(({ birthDate, birthYear }) => birthDate ?? birthYear);
    for (const text of ['Nato il 3 marzo 1050.', 'Nato nel 1050.', 'Classe 1849.', 'Data di nascita 31/12/1849.']) assert.deepEqual(read(text), [], text);
    assert.deepEqual(read('Nato il 1 gennaio 1850. Nato nel 1850.'), ['1850-01-01', 1850]);
});

test('la nascita dettata si legge con la sua frase, esatta o solo con l’anno, e mai quella di un familiare', () => {
    const read = (text: string) => findSpokenBirths(dictated(text)).map(({ birthDate, birthYear, passage }) => [birthDate ?? birthYear, passage.text]);
    for (const [text, value] of [['Paziente Generico Esempio, nato il 3 marzo 1950.', '1950-03-03'], ['Nata a Forlì il 07/12/1961.', '1961-12-07'], ['Data di nascita: 1-2-1980, tosse.', '1980-02-01'],
        ['Nato nel 1948 in Svizzera.', 1948], ['Signora Prova, classe 1939.', 1939]] as const) assert.deepEqual(read(text), [[value, text]], text);
    for (const text of ['La figlia è nata il 3 marzo 1950.', 'È qui la mamma. Nata il 3 marzo 1950.', 'Nato il 31/02/1950.', 'È nato a Milano, visto il 3 marzo 1950.', 'Classe NYHA 2.', 'Visita del 3 marzo 2026.']) assert.deepEqual(read(text), [], text);
    assert.deepEqual(read('Nato il 3 marzo 1950. Tosse. Febbre. Data di nascita 03/03/1950.').length, 1);
    for (const next of ['Tosse', 'La figlia riferisce tosse']) assert.deepEqual(read(`Nato il 3 marzo 1950. ${next}. Febbre. La figlia, nata il 3 marzo 1950.`), [], next);
});

test('un codice valido si riconosce contiguo, a gruppi o con le cifre a parole, con la sua frase', () => {
    const codes = (text: string) => findWrittenTaxCodes(dictated(text)).map(({ taxCode }) => taxCode);
    for (const text of [genericCode, expandDemoIdentifiers('codice cf_test_00000176.'), `${grouped(genericCode)}`, `${[...genericCode.slice(0, 3)].join(' ')}, ${[...genericCode.slice(3, 6)].join(' ')}, 80 A 01, X ${genericCode.slice(12, 15)} ${genericCode.at(-1)}`, `${grouped(genericCode, '-')}`,
        `${spokenIdentifier(genericCode, 'otto zero')}`, `Codice fiscale ${spokenIdentifier(genericCode)}.`]) assert.deepEqual(codes(text), [genericCode], text);
    const later = taxCode(demoIdentifier(156));
    assert.deepEqual(codes(later.replace('23T23', ' ventitré T ventitre ')), [later]);
    assert.deepEqual(codes(`${genericCode} e ${later}, ripeto ${genericCode}`), [genericCode, later]);
    for (const text of ['', demoIdentifier(6), `X${genericCode}`, `${genericCode}1`, 'SMP GRC 80A01']) assert.deepEqual(codes(text), [], text);
    assert.deepEqual(findWrittenTaxCodes(dictated(`Visita. Codice fiscale della mamma ${spokenIdentifier(genericCode)}.`))[0]?.passage,
        { document: null, text: `Visita. Codice fiscale della mamma ${spokenIdentifier(genericCode)}.`, relative: true });
    assert.equal(findWrittenTaxCodes(dictated(`È qui con la mamma. Pesa ottantacinque chili, pressione novantanove. Il codice è ${spokenIdentifier(genericCode)}.`))[0]?.passage.relative, false);
});

test('ogni anno di nascita dettato in parole si legge nel codice, da zero a novantanove', () => {
    const units = ['', 'uno', 'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove'], tens = ['venti', 'trenta', 'quaranta', 'cinquanta', 'sessanta', 'settanta', 'ottanta', 'novanta'];
    const spoken = [...units.map(unit => 'zero ' + (unit || 'zero')), 'dieci', 'undici', 'dodici', 'tredici', 'quattordici', 'quindici', 'sedici', 'diciassette', 'diciotto', 'diciannove',
        ...tens.flatMap(ten => units.map(unit => (/^[uo]/u.test(unit) ? ten.slice(0, -1) : ten) + unit))];
    assert.equal(spoken.length, 100);
    for (const [year, words] of spoken.entries()) {
        const code = taxCode(`${genericCode.slice(0, 6)}${String(year).padStart(2, '0')}${genericCode.slice(8, 15)}`);
        assert.deepEqual(findWrittenTaxCodes([{ document: 'Trascrizione', text: `Codice fiscale ${spokenIdentifier(code, words)}.` }]).map(found => found.taxCode), [code], words);
    }
});
