import assert from 'node:assert/strict';
import test from 'node:test';
import { isValidItalianTaxCode } from '../../patient-identity';
import { findSpokenBirths, findSpokenNames, findTaxCodeNames, findTaxCodePassage, findWrittenTaxCodes, proposeSpokenIdentityFields, spokenPerson } from './dossier-identity';

const mario = 'RSSMRA80A01F205X';
const dictated = (text: string) => [{ document: null, text }];
const taxCode = (body: string) => {
    const code = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => body + letter).find(isValidItalianTaxCode);
    assert.ok(code);
    return code;
};
const names = (text: string, code = mario) => findTaxCodeNames(dictated(text), code).map(({ firstName, lastName }) => [firstName, lastName]);

test('trova il nome senza etichette, in ogni ordine, con la frase da cui viene', () => {
    for (const text of ['Buongiorno, visito il signor Mario Rossi, accompagnato dalla moglie Anna Bianchi.', 'ROSSI MARIO\nReferto', 'Rossi, Mario',
        'Cognome: ROSSI\nNome: MARIO\nData di nascita: 01/01/1980', 'Nome Mario Cognome Rossi', 'Cognome e nome: Rossi Mario Nato il 01/01/1980']) {
        assert.deepEqual(names(text), [['Mario', 'Rossi']], text);
    }
    const [found] = findTaxCodeNames([{ document: 'referto.pdf', text: 'Referto.\nPaziente ROSSI MARIO di anni 46.\nAltro.' }], mario);
    assert.deepEqual(found?.passage, { document: 'referto.pdf', text: 'Referto.\nPaziente ROSSI MARIO di anni 46.', relative: false });
});

test('la figlia o il papà restano una scelta con avviso, mai un nome certo', () => {
    for (const [text, firstName] of [
        ['È qui la figlia, la signora Maria Rossi.', 'Maria'],
        ['Risponde Maria Rossi, figlia del paziente.', 'Maria'],
        ['La figlia si chiama Maria Rossi.', 'Maria'],
        ['Figlia Maria Rossi presente.', 'Maria'],
        ['Il paziente è accompagnato dal papà Mario Rossi.', 'Mario'],
        ['È qui la figlia. Si chiama Maria Rossi.', 'Maria'],
        ['È accompagnato da Maria Rossi.', 'Maria'],
    ] as const) {
        const [option, ...others] = findTaxCodeNames(dictated(text), mario);
        assert.deepEqual([option?.firstName, option?.lastName, option?.passage.relative, others.length], [firstName, 'Rossi', true, 0], text);
    }
    assert.deepEqual(names('Paziente Mario Rossi. In sala c’è Maria Rossi.'), [['Mario', 'Rossi'], ['Maria', 'Rossi']]);
    assert.equal(findTaxCodeNames(dictated('Visito Mario Rossi. La figlia riferisce dolore.'), mario)[0]?.passage.relative, false);
    assert.equal(findTaxCodeNames(dictated('Visito Nicolò D’Amico.'), 'DMCNCL80A01F205E')[0]?.passage.relative, false);
});

test('una seconda frase che nomina un familiare prevale sulla prima', () => {
    const [found] = findTaxCodeNames(dictated('Maria Rossi in sala.\nPoi parla.\nLa figlia Maria Rossi riferisce.'), mario);
    assert.equal(found?.passage.relative, true);
    assert.match(found.passage.text, /La figlia Maria Rossi/u);
});

test('il codice fiscale non produce mai un nome', () => {
    for (const text of ['MARIO RSSMRA80A01F205X', mario, 'MARIO RSSMRA 80A01 F205X', 'RSS MRA 80A01 F205X', 'Codice RSS MRA 80A01', 'MARIO RSSMRA, 80A01F205X', 'RSSMRA Mario']) {
        assert.deepEqual(names(text), [], text);
    }
    assert.deepEqual(names('Codice REA LEO 80A01 F205X', taxCode('REALEO80A01F205')), []);
    assert.deepEqual(names('Paziente Leo Rea', taxCode('REALEO80A01F205')), [['Leo', 'Rea']]);
    for (const [text, body] of [['NRE MRA 80 A 01 F 205', 'NREMRA80A01F205'], ['LEO, MRA, 8 0 A 0 1 F 2 0 5', 'LEOMRA80A01F205'],
        ['NRE MRA 80 A 01 F 205', 'NREMRA85T10A562'], ['NRE MRA otto zero A zero uno F due zero cinque', 'NREMRA85T10A562'],
        ['NRE MRA 8 L A 0 1 F 2 0 5', 'NREMRA8LA01F205'], ['NRE MRA otto L A zero uno F due zero cinque', 'NREMRA8LA01F205']] as const) {
        const code = taxCode(body);
        assert.deepEqual(names(`Codice fiscale ${text} ${code.at(-1)}.`, code), [], `${text} / ${body}`);
    }
    assert.deepEqual(names('Visito Ugo Pin 84 anni, stabile.', taxCode('PNIGUO42A01F205')), [['Ugo', 'Pin']]);
    assert.deepEqual(names('Paziente Lucia Verdi'), []);
    assert.deepEqual(names('visito mario rossi'), []);
});

test('le sei lettere del codice dettato con i numeri a parole, compitate o spezzate non sono un nome', () => {
    const leo = taxCode('REALEO80A01F205'), mra = taxCode('NREMRA80A01F205');
    for (const text of ['Codice fiscale REA LEO ottanta A zero uno F due zero cinque M.', 'Rea Leo Ottanta A Zero Uno F Due Zero Cinque M.', 'rea leo ottanta a zero uno f due zero cinque m.',
        'REA LEO ottanta cinque A zero uno.', 'REA LEO ottantacinque D quarantuno.', 'REA, LEO, ottanta, A, zero uno.', 'REA LEO otto zero A zero uno.', 'REA LEO ottanta A come Ancona zero uno.',
        'REA LEO ottanta acca zero uno.', 'REA LEO 80 A come Ancona 01 F 205.', 'REA LEO. Ottanta A zero uno.', 'REA LEO ottanta. A zero uno.', 'Codice fiscale REA\nLEO ottanta A zero uno.',
        'Il codice fiscale è REA LEO. Poi ottanta A zero uno.', 'Il codice comincia per REA LEO.', 'Codice fiscale REA LEO 80 A 1 F 205 M.', 'R-E-A L-E-O ottanta A zero uno.', 'R E A L E O ottanta A zero uno.',
        'REA LEO diciassette A zero uno.', 'REA LEO ottanta A diciotto.', 'REA LEO ottanta A diciannove.']) {
        assert.deepEqual(names(text, leo), [], text);
    }
    for (const month of ['bi', 'ci', 'di', 'pi', 'ti', 'elle', 'emme', 'erre', 'esse']) assert.deepEqual(names(`Rea Leo ottanta ${month} zero uno.`, leo), [], month);
    assert.deepEqual(names('Paziente Leo, codice REA LEO ottanta A zero uno.', leo), []);
    for (const text of ['Mario Rssmra ottanta A zero uno.', 'Mario Rss-Mra ottanta A zero uno.', 'MARIO R-S-S-M-R-A ottanta A zero uno.', 'Rossi M-R-A ottanta.']) assert.deepEqual(names(text), [], text);
    for (const text of ['MARIO NRE MRA ottanta A zero uno.', 'Codice NRE MRA.']) assert.deepEqual(names(text, mra), [], text);
});

test('le sei lettere nell’ordine del codice non sono un nome se il testo nomina un codice', () => {
    const leo = taxCode('REALEO82B12F205'), mra = taxCode('NREMRA80A01F205');
    for (const text of ['Il codice fiscale è questo. Rea Leo, anno ottantadue, mese bi, giorno dodici.', 'Il codice fiscale del signore è questo. Rea Leo, anno ottantadue.',
        'Ecco il codice, lo leggo dalla tessera sanitaria che mi porge adesso: Rea Leo, anno ottantadue.', 'CF.\nRea Leo, anno ottantadue.', 'C.F. Rea Leo, anno ottantadue.', 'C. F. Rea Leo, anno ottantadue.', 'Il C.F. è questo. Rea Leo, anno ottantadue.',
        `Il codice fiscale, che leggo dalla tessera${' portata oggi dal signore e molto sbiadita'.repeat(8)}, è il seguente: Rea Leo, anno ottantadue.`, 'Paziente: Rea Leo. Codice fiscale REA LEO ottanta A zero uno F due zero cinque M.', 'Rea Leo, anno ottantadue: questo è il codice.', `Rea Leo, anno ottantadue.${' Racconta la giornata.'.repeat(20)} Questo è il codice.`, 'C.\nF. Rea Leo, anno ottantadue.',
        'Codice fiscale paziente: Rea Leo, anno ottantadue.', `Codice fiscale ${leo} Cognome e nome REA LEO`, `Codice fiscale del signor Rea Leo: ${leo}`]) assert.deepEqual(names(text, leo), [], text);
    assert.deepEqual(names('Il codice fiscale è questo. Nre Mra, anno ottanta, mese a, giorno uno.', mra), []);
    assert.deepEqual(names('Il codice fiscale è questo. Rea Leo, anno ottantadue. Leo Rea è il paziente.', leo), [['Leo', 'Rea']]);
});

test('chi si chiama con le stesse lettere del codice resta trovabile altrove nel testo', () => {
    const leo = taxCode('REALEO80A01F205');
    for (const text of ['Codice fiscale REA LEO ottanta A zero uno. Visito Leo Rea, ottanta anni.', 'Visito Rea Leo, ottanta anni.', 'Rea Leo ha due figli.', 'Rea Leo, tre giorni di febbre.', 'REA LEO 01/01/1980 M',
        'REA LEO 46 anni', 'Codice fiscale: Cognome REA Nome LEO']) {
        assert.deepEqual(names(text, leo), [['Leo', 'Rea']], text);
    }
    for (const text of ['Codice fiscale di Mario Rossi: RSS MRA ottanta A zero uno.', 'Codice fiscale Rossi Mario RSSMRA ottanta A zero uno.']) assert.deepEqual(names(text), [['Mario', 'Rossi']], text);
});

test('le parole con la maiuscola che continuano il nome si vedono tutte', () => {
    assert.deepEqual(names('Visito Rossi Mario Luigi, stabile.'), [['Mario Luigi', 'Rossi']]);
    assert.deepEqual(names('Visito Mario Luigi Rossi.'), [['Mario Luigi', 'Rossi']]);
    assert.deepEqual(names('Visito Mario Rossi Bianchi.'), [['Mario', 'Rossi Bianchi']]);
    assert.deepEqual(names('Visito Rossi Bianchi Mario.'), [['Mario', 'Rossi Bianchi']]);
    assert.deepEqual(names('Cognome: DE LUCA\nNome: NICOLÒ', taxCode('DLCNCL80A01F205')), [['Nicolò', 'De Luca']]);
    assert.deepEqual(names('Visito Anna Maria D’Amico.', taxCode('DMCNMR80A41F205')), [['Anna Maria', 'D’Amico']]);
    assert.deepEqual(names("ROSSI NICOLO'", taxCode('RSSNCL80A01F205')), [["Nicolo'", 'Rossi']]);
});

test('la frase del codice fiscale si trova anche dettata a gruppi e segnala il familiare', () => {
    assert.deepEqual(findTaxCodePassage(dictated('Visita. Codice fiscale della figlia RSS MRA 80A01 F205X.'), mario),
        { document: null, text: 'Visita. Codice fiscale della figlia RSS MRA 80A01 F205X.', relative: true });
    assert.equal(findTaxCodePassage(dictated('La figlia ha RSS MRA otto zero A zero uno F due zero cinque X.'), mario)?.relative, true);
    assert.equal(findTaxCodePassage(dictated('Paziente rssmra80a01f205x.'), mario)?.relative, false);
    assert.equal(findTaxCodePassage(dictated('Paziente XRSSMRA80A01F205X.'), mario), undefined);
    assert.equal(findTaxCodePassage(dictated('Nessun codice.'), mario), undefined);
});

test('un testo lungo e tutto maiuscolo si legge in tempi brevi', () => {
    const line = 'REFERTO DI LABORATORIO ANALISI CLINICHE ESAME EMOCROMO CON FORMULA LEUCOCITARIA COMPLETA\n';
    const started = performance.now();
    assert.deepEqual(names(line.repeat(4000) + 'ROSSI MARIO'), [['Mario', 'Rossi']]);
    assert.ok(performance.now() - started < 2000);
});

test('la frase che nomina il papà non propone il suo nome nel dettato', () => {
    assert.deepEqual(proposeSpokenIdentityFields('Il papà si chiama Mario Rossi.', null), []);
    assert.deepEqual(proposeSpokenIdentityFields('Accompagna il papà. Nome Mario, cognome Rossi.', null), []);
});

test('chi accompagna o è di famiglia, anche al plurale, non presta il nome al paziente', () => {
    const relatives = ['la moglie', 'il marito', 'i mariti', 'il figlio', 'la figlia', 'i figli', 'le figlie', 'la madre', 'il padre', 'la mamma', 'il papà', 'i genitori',
        'il fratello', 'i fratelli', 'la sorella', 'le sorelle', 'il nonno', 'la nonna', 'i nonni', 'lo zio', 'la zia', 'il nipote', 'i nipoti', 'il cugino', 'la cugina', 'i cugini',
        'il compagno', 'la compagna', 'il fidanzato', 'la fidanzata', 'il suocero', 'la suocera', 'il cognato', 'la cognata', 'il genero', 'la nuora', 'la badante',
        'il vicino', 'la vicina', 'l’amico', 'l’amica', 'il parente', 'i parenti'];
    for (const person of relatives) {
        assert.deepEqual(proposeSpokenIdentityFields(`Visita con ${person}. Nome Marco, cognome Verdi.`, null), [], person);
    }
    for (const person of [...relatives, 'il tutore', 'la tutrice']) {
        assert.equal(findTaxCodeNames(dictated(`È qui con ${person}, Maria Rossi.`), mario)[0]?.passage.relative, true, person);
        assert.equal(findTaxCodePassage(dictated(`Il codice fiscale di chi è qui, ${person}, è ${mario}.`), mario)?.relative, true, person);
    }
});

test('senza codice il nome dettato si legge dalla sua frase e dice se c’è un familiare', () => {
    const read = (text: string) => findSpokenNames(dictated(text)).map(({ name, passage }) => [name, passage.text, passage.relative]);
    for (const [text, name, relative] of [
        ['Paziente Mario Rossi, settanta anni.', 'Mario Rossi', false],
        ['Visito il signor Hans Müller, turista.', 'Hans Müller', false],
        ['Neonato Luca Verdi, quattro giorni.', 'Luca Verdi', false],
        ['È qui la figlia, la signora Maria Rossi.', 'Maria Rossi', true],
        ['La sig.ra Anna Maria D’Amico riferisce tosse.', 'Anna Maria D’Amico', false],
        ['Buongiorno, mi chiamo GIULIA NERI.', 'Giulia Neri', false],
        ['Nome: Carla, cognome: Bruni.', 'Carla Bruni', false],
        ['Paziente Anna Dottori.', 'Anna Dottori', false],
    ] as const) assert.deepEqual(read(text), [[name, text, relative]], text);
    assert.deepEqual(read('Paziente: Buongiorno dottore. Ho la tosse. La paziente sta meglio. Visita di controllo.'), []);
    for (const doctor of ['Dottor', 'Dottore', 'Dottoressa', 'Dott.', 'Dott.ssa']) assert.deepEqual(read(`Buongiorno, sono ${doctor} Bianchi.`), [], doctor);
    assert.deepEqual(read('Il signor Rossi Nato a Milano.'), [['Rossi', 'Il signor Rossi Nato a Milano.', false]]);
    for (const next of ['', ' La figlia riferisce tosse. Torace libero.']) assert.deepEqual(read(`Paziente Mario Rossi.${next} Il signor Mario Rossi è con la moglie.`).map(([name, , relative]) => [name, relative]), [['Mario Rossi', true]]);
    assert.deepEqual(findSpokenNames([{ document: 'Nota', text: 'Assistita Anna Bianchi.' }]).map(({ passage }) => passage.document), ['Nota']);
});

test('nome e cognome si propongono solo da un nome intero e mai da una frase con un familiare', () => {
    const read = (text: string) => findSpokenNames(dictated(text)).map(spokenPerson);
    for (const [text, firstName, lastName] of [['Paziente Mario Rossi.', 'Mario', 'Rossi'], ['La signora Anna Maria D’Amico ha tosse.', 'Anna Maria', 'D’Amico'],
        ['Visito Carlo De Luca.', 'Carlo', 'De Luca'], ['Paziente Rosa Di San Marzano.', 'Rosa Di San', 'Marzano'], ['Paziente Di Rossi.', 'Di', 'Rossi']] as const)
        assert.deepEqual(read(text), [{ firstName, lastName }], text);
    for (const text of ['Il signor Rossi ha tosse.', 'È qui la figlia, la signora Maria Rossi.', 'Il signor Mario Rossi, accompagnato dalla badante.']) assert.deepEqual(read(text), [undefined], text);
});

test('chi accompagna toglie il nome e la nascita solo dalla stessa frase o da quella prima, e un neonato resta il paziente della sua frase', () => {
    const read = (text: string) => [findSpokenNames(dictated(text)).map(name => [name.name, Boolean(spokenPerson(name)), name.passage.relative, name.passage.text]), findSpokenBirths(dictated(text)).length];
    for (const [text, name, relative] of [['Paziente Mario Rossi, nato il 3 marzo 1950. La figlia riferisce tosse.', 'Mario Rossi', 'after'], ['Sono Anna Verdi, nata il 3 marzo 1985. Porto la bambina.', 'Anna Verdi', 'after'],
        ['La signora Anna Verdi, nata il 3 marzo 1985, tiene in braccio il neonato.', 'Anna Verdi', true], ['È l’amministratore di sostegno. Il signor Ivo Neri, nato il 3 marzo 1950.', 'Ivo Neri', true],
        ['Il signor Ivo Neri, nato il 3 marzo 1950. È l’amministratore di sostegno.', 'Ivo Neri', 'after']] as const) assert.deepEqual(read(text), [[[name, relative === 'after', relative, text]], Number(relative === 'after')], text);
    for (const text of ['Neonato Leo Verdi, nato il 3 dicembre 2026. Il neonato pesa tre chili.', 'Il bambino si chiama Leo Verdi, nato il 3 marzo 2020. Il bambino ha tosse.', 'Paziente Leo Verdi, nato il 3 marzo 1950. Tosse. La figlia chiama domani.'])
        assert.deepEqual([read(text)[1], findSpokenNames(dictated(text)).map(spokenPerson)], [1, [{ firstName: 'Leo', lastName: 'Verdi' }]], text);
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

test('il cognome D’Amico non è un amico, l’amico sì', () => {
    const read = (text: string) => findSpokenNames(dictated(text)).map(({ passage }) => passage.relative);
    for (const apostrophe of ["'", '’', 'ʼ']) {
        assert.deepEqual(read(`Paziente Nicolò D${apostrophe}Amico. Il signor D${apostrophe}Amico ha tosse.`), [false, false], apostrophe);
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
    for (const [text, value] of [['Paziente Mario Rossi, nato il 3 marzo 1950.', '1950-03-03'], ['Nata a Forlì il 07/12/1961.', '1961-12-07'], ['Data di nascita: 1-2-1980, tosse.', '1980-02-01'],
        ['Nato nel 1948 in Svizzera.', 1948], ['Signora Bianchi, classe 1939.', 1939]] as const) assert.deepEqual(read(text), [[value, text]], text);
    for (const text of ['La figlia è nata il 3 marzo 1950.', 'È qui la mamma. Nata il 3 marzo 1950.', 'Nato il 31/02/1950.', 'È nato a Milano, visto il 3 marzo 1950.', 'Classe NYHA 2.', 'Visita del 3 marzo 2026.']) assert.deepEqual(read(text), [], text);
    assert.deepEqual(read('Nato il 3 marzo 1950. Tosse. Febbre. Data di nascita 03/03/1950.').length, 1);
    for (const next of ['Tosse', 'La figlia riferisce tosse']) assert.deepEqual(read(`Nato il 3 marzo 1950. ${next}. Febbre. La figlia, nata il 3 marzo 1950.`), [], next);
});

test('un codice valido si riconosce contiguo, a gruppi o con le cifre a parole, con la sua frase', () => {
    const codes = (text: string) => findWrittenTaxCodes(dictated(text)).map(({ taxCode }) => taxCode);
    for (const text of [mario, 'codice rssmra80a01f205x.', 'RSS MRA 80A01 F205X', 'R S S, M R A, 80 A 01, F 205 X', 'RSS-MRA-80A01-F205X',
        'RSS MRA otto zero A zero uno F due zero cinque X', 'Codice fiscale RSS MRA ottanta A zero uno F due zero cinque X.']) assert.deepEqual(codes(text), [mario], text);
    const later = taxCode('VRDLCU23T23F205');
    assert.deepEqual(codes(later.replace('23T23', ' ventitré T ventitre ')), [later]);
    assert.deepEqual(codes(`${mario} e ${later}, ripeto ${mario}`), [mario, later]);
    for (const text of ['', 'RSSMRA80A01F205Y', `X${mario}`, `${mario}1`, 'RSS MRA 80A01']) assert.deepEqual(codes(text), [], text);
    assert.deepEqual(findWrittenTaxCodes(dictated('Visita. Codice fiscale della mamma RSS MRA ottanta A zero uno F due zero cinque X.'))[0]?.passage,
        { document: null, text: 'Visita. Codice fiscale della mamma RSS MRA ottanta A zero uno F due zero cinque X.', relative: true });
    assert.equal(findWrittenTaxCodes(dictated('È qui con la mamma. Pesa ottantacinque chili, pressione novantanove. Il codice è RSS MRA ottanta A zero uno F due zero cinque X.'))[0]?.passage.relative, false);
});

test('ogni anno di nascita dettato in parole si legge nel codice, da zero a novantanove', () => {
    const units = ['', 'uno', 'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove'], tens = ['venti', 'trenta', 'quaranta', 'cinquanta', 'sessanta', 'settanta', 'ottanta', 'novanta'];
    const spoken = [...units.map(unit => 'zero ' + (unit || 'zero')), 'dieci', 'undici', 'dodici', 'tredici', 'quattordici', 'quindici', 'sedici', 'diciassette', 'diciotto', 'diciannove',
        ...tens.flatMap(ten => units.map(unit => (/^[uo]/u.test(unit) ? ten.slice(0, -1) : ten) + unit))];
    assert.equal(spoken.length, 100);
    for (const [year, words] of spoken.entries()) {
        const code = taxCode(`RSSMRA${String(year).padStart(2, '0')}A01F205`);
        assert.deepEqual(findWrittenTaxCodes([{ document: 'Trascrizione', text: `Codice fiscale RSS MRA ${words} A zero uno F due zero cinque ${code.at(-1)}.` }]).map(found => found.taxCode), [code], words);
    }
});
