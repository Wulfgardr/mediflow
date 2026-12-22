import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { parseAifaCsv } from '../../aifa-catalog';
import { createClinicalEntryIndex } from '../../clinical-entry-index';
import { parseWhoTabulation } from '../../reference-data/icd11-embedded-parser';
import { visitCoverage, type VisitMention } from './visit-coverage';

type Note = [string, ...string[]];
const development: Note[] = [
    ['Racconta di aver avuto orticaria anni fa. Allergica alla penicillina e al lattice, comparsa di pomfi in pochi minuti. Oggi sta bene.', 'allergy:penicillina', 'allergy:lattice'],
    ['Nega dolore toracico, assume ramipril 5 mg e metformina 850 mg. Rivediamo insieme il diario della pressione.', 'therapy:ramipril', 'therapy:metformina'],
    ['La madre ha il diabete, il paziente presenta ipertensione da alcuni anni e prende bisoprololo 2,5 mg al mattino.', 'diagnosis:ipertensione', 'therapy:bisoprololo'],
    ['Il figlio riferisce che assume amlodipina 5 mg tutte le sere. Ha portato le confezioni in ambulatorio.', 'therapy:amlodipina'],
    ['Signora diabetica di tipo 2 e ipertesa, viene per rinnovo del piano. Non lamenta disturbi nuovi.', 'diagnosis:diabete tipo 2', 'diagnosis:ipertensione'],
    ['Rivalutata dopo la dimissione, esiti di ictus ischemico, insufficienza renale cronica stadio G4. Si muove con il bastone.', 'diagnosis:ictus', 'diagnosis:renale cronica stadio g4'],
    ['Su indicazione del curante ha sostituito enalapril con losartan 50 mg. Non accusa più tosse.', 'stop:enalapril', 'therapy:losartan'],
    ['La pressione resta alta a domicilio. Passa da ramipril a valsartan 80 mg, ci rivediamo tra dieci giorni.', 'stop:ramipril', 'therapy:valsartan', 'checkup:ci rivediamo'],
    ['P: emocromo, creatinina e visita cardiologica entro un mese. Consegnate le richieste al paziente.', 'service:emocromo', 'service:creatinina', 'service:visita cardiologica'],
    ['Non ha portato il diario. P: insulina glargine 12 UI la sera e colecalciferolo 8 gocce la mattina.', 'therapy:insulina glargine', 'therapy:colecalciferolo'],
    ['O: torace libero, addome trattabile e non dolente. Consiglio passeggiate e alimentazione varia, rilasciato certificato.'],
    ['Nega asma, ipertensione e diabete. Il padre soffre di epilessia. Non emergono problemi nuovi.'],
    ['È intollerante al lattosio, riferisce gonfiore dopo i pasti. Torna fra tre settimane con il diario alimentare.', 'allergy:lattosio', 'checkup:torna fra'],
    ['Per il dolore al ginocchio smette ibuprofene, ora prende paracetamolo 500 mg al bisogno. P: radiografia del ginocchio.', 'stop:ibuprofene', 'therapy:paracetamolo', 'service:radiografia'],
];
const heldOut: Note[] = [
    ['In occasione del cambio di medico riferisce allergia agli acari e alle graminacee, rinite in primavera. Al momento è asintomatica.', 'allergy:acari', 'allergy:graminacee'],
    ['Il paziente è allergico all’amoxicillina, rash diffuso dopo la prima dose. Non sono disponibili i referti del ricovero.', 'allergy:amoxicillina'],
    ['Nega nausea e vomito ma prosegue pantoprazolo 20 mg prima di colazione. Ci rivediamo a gennaio per fare il punto.', 'therapy:pantoprazolo', 'checkup:ci rivediamo'],
    ['La moglie riferisce che prende furosemide 25 mg ogni giorno e spironolattone 100 mg la sera. Si pesa regolarmente a casa.', 'therapy:furosemide', 'therapy:spironolattone'],
    ['È cardiopatico, epilettico fin da ragazzo. Non ha avuto altre crisi e viene accompagnato per la richiesta di certificazione.', 'diagnosis:cardiopatia', 'diagnosis:epilessia'],
    ['Il padre era iperteso, la paziente ha asma bronchiale e usa il distanziatore. All’auscultazione non rilevo sibili.', 'diagnosis:asma'],
    ['Dalla relazione del nefrologo risulta malattia renale cronica di secondo stadio. P: ecografia renale e visita nefrologica.', 'diagnosis:renale cronica di secondo stadio', 'service:ecografia', 'service:visita nefrologica'],
    ['Dopo il ricovero ha sostituito atorvastatina 20 mg con rosuvastatina 10 mg, ben tollerata. Non porta gli esami.', 'stop:atorvastatina', 'therapy:rosuvastatina'],
    ['La signora non prende più omeprazolo. È intollerante allo iodio, bruciore dopo una medicazione. Rinnovo la certificazione.', 'stop:omeprazolo', 'allergy:iodio'],
    ['P: insulina lispro 6 unità a pranzo e 4 unità a cena. Chiedo un profilo glicemico a domicilio per tre giorni.', 'therapy:insulina lispro', 'service:profilo glicemico'],
    ['Il fratello è diabetico e assume insulina. La signora nega patologie note, porta moduli per il rinnovo della patente.'],
    ['O: ben orientato, respiro regolare, polsi presenti e simmetrici. Si consiglia di ridurre il sale e di camminare ogni giorno.'],
    ['Conferma la terapia abituale con levotiroxina 75 mcg al risveglio. P: TSH e visita endocrinologica, torna fra sei mesi.', 'therapy:levotiroxina', 'service:tsh', 'service:visita endocrinologica', 'checkup:torna fra'],
    ['Al colloquio riferisce allergia ai crostacei e alla frutta secca, edema del labbro. Non ricorda quando sia avvenuto il primo episodio.', 'allergy:crostacei', 'allergy:frutta secca'],
];

const validation: Note[] = [
    ['Cambio medico dopo trasloco. Allergie riferite: ibuprofene e ketoprofene, orticaria al volto dopo pochi minuti. Non porta documenti.', 'allergy:ibuprofene', 'allergy:ketoprofene'],
    ['Viene per dolore al ginocchio. In passato reazione allergica all’aspirina, gonfiore delle labbra. Usa il bastone per uscire.', 'allergy:aspirina'],
    ['S: Sta meglio da quando è a casa. Allergie e intolleranze: tramadolo. P: visita geriatrica, ci vediamo fra due settimane.', 'allergy:tramadolo', 'service:visita geriatrica', 'checkup:ci vediamo'],
    ['Dal referto del ricovero risultano cirrosi epatica e piastrinopenia persistente. La moglie lo aiuta con le attività quotidiane.', 'diagnosis:cirrosi epatica', 'diagnosis:piastrinopenia'],
    ['Da tempo in cura per sindrome delle gambe senza riposo. Prende pregabalin 75 mg dopo cena. Riposa meglio, non riferisce cadute.', 'diagnosis:sindrome delle gambe', 'therapy:pregabalin'],
    ['Ha avuto una frattura del collo del femore destro nel mese di agosto. Il recupero del cammino è stato lento ma progressivo.', 'diagnosis:frattura del collo del femore'],
    ['Dimesso ieri, emiparesi destra e disfagia per i liquidi. Il figlio riferisce che prende clopidogrel 75 mg ogni mattina.', 'diagnosis:emiparesi destra', 'diagnosis:disfagia', 'therapy:clopidogrel'],
    ['Viene con gli esami del mese scorso. Glicemia 104 mg/dl, uricemia 5,2 mg/dl. Non modifica le abitudini alimentari.', 'observation:glicemia'],
    ['La sorella ha ipotiroidismo e prende levotiroxina, il padre ha avuto un infarto. La paziente nega disturbi e chiede una certificazione.'],
    ['Sospetta colecistite da confermare con ecografia addominale. Per il momento non ha febbre e riesce ad alimentarsi.', 'diagnosis:colecistite', 'service:ecografia'],
    ['Attende la chiamata del centro. Impegnativa per mammografia e visita senologica. Ci sentiamo tra un mese per gli esiti.', 'service:mammografia', 'service:visita senologica', 'checkup:ci sentiamo'],
    ['Dopo la dimissione il sonno è irregolare. P: melatonina 2 mg la sera, paracetamolo se cefalea. Torna tra dieci giorni.', 'therapy:melatonina', 'therapy:paracetamolo', 'checkup:torna'],
    ['Rivediamo la lista portata dal marito. Vitamina B12 1000 mcg al giorno e acido folico 5 mg una volta alla settimana.', 'therapy:vitamina b12', 'therapy:acido folico'],
    ['A: carcinoma della mammella sinistra operato nel 2019. Prosegue il percorso con il centro oncologico, non porta referti recenti.', 'diagnosis:carcinoma della mammella'],
    ['Lamenta stanchezza al risveglio, sospette apnee notturne. Richiedo polisonnografia e visita pneumologica. Non ha ancora prenotato.', 'diagnosis:apnee notturne', 'service:polisonnografia', 'service:visita pneumologica'],
];

const aifa = process.env.WUL850_AIFA_CSV;
let index: ReturnType<typeof createClinicalEntryIndex> | undefined;
function describe(m: VisitMention) {
    return (m.suspended ? 'stop' : m.kind) + ':' + m.label.toLowerCase();
}
function localIndex() {
    assert.ok(aifa);
    return index ??= createClinicalEntryIndex({ diagnoses: parseWhoTabulation(readFileSync('assets/reference-data/icd11/catalog.zip')).entries,
        drugs: parseAifaCsv(readFileSync(aifa, 'utf8')).drugs, prosthetics: [], scales: [], exemptions: [] });
}

const options = { skip: !aifa && 'Indicare WUL850_AIFA_CSV con il catalogo pubblico completo' };
test('AIFA: organi e allergeni non sono terapie', options, () => {
    const catalog = localIndex();
    const scan = (text: string) => visitCoverage([{ text, sourceId: 'n', visitId: 'v' }], {}, catalog);
    for (const organ of ['pancreas', 'colon', 'rene', 'prostata']) {
        const label = 'carcinoma ' + (organ === 'prostata' ? 'della ' : 'del ') + organ;
        assert.deepEqual(scan(label).map(m => [m.kind, m.label]), [['diagnosis', label]]);
    }
    for (const drug of ['ramipril', 'ibuprofene', 'aspirina', 'insulina']) {
        for (const header of ['Allergie riferite:', 'Allergie e intolleranze:', 'Reazione allergica a']) {
            const text = header + ' ' + drug + ' 5 mg';
            assert.deepEqual(scan(text).map(m => [m.kind, m.label]), [['allergy', drug]], text);
        }
    }
});

for (const [name, notes] of [['regolazione', development], ['indipendente', heldOut], ['validazione', validation]] as const) {
    test('dettati lunghi con AIFA, ' + name, options, t => {
        const catalog = localIndex();
        const missed: string[] = [], extra: string[] = [];
        let tp = 0;
        for (const [i, [text, ...expected]] of notes.entries()) {
            const found = visitCoverage([{ text, sourceId: 'n', visitId: 'v' }], {}, catalog);
            for (const key of expected) {
                const [kind, label] = key.split(':');
                const at = found.findIndex(m => describe(m).startsWith(kind + ':') && m.label.toLowerCase().includes(label!) && (kind !== 'allergy' || m.label.toLowerCase() === label));
                if (at < 0) missed.push((i + 1) + ' ' + key);
                else { tp++; found.splice(at, 1); }
            }
            extra.push(...found.map(m => (i + 1) + ' ' + describe(m)));
        }
        t.diagnostic(JSON.stringify({ tp, missed, extra }));
        assert.ok(tp / (tp + missed.length) >= 0.85);
        assert.ok(tp / (tp + extra.length) >= 0.9);
        assert.deepEqual(missed.filter(key => key.includes('allergy:')), []);
    });
}
