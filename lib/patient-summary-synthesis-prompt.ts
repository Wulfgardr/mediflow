import { synthesisDocumentSources, type PatientSummarySynthesisMoment, type PatientSummarySynthesisRequest } from './patient-summary-synthesis-contract';
import { SUMMARY_SECTION_TITLES } from './patient-summary';

const MOMENT_LABELS: Readonly<Record<PatientSummarySynthesisMoment, string>> = {
    chart_opening: 'il medico apre la scheda del paziente',
};

function instructions(request: PatientSummarySynthesisRequest): string {
    return [
        `Scrivi per il medico un testo breve in italiano, al massimo ${request.limits.maxSentences} frasi di al massimo ${request.limits.maxSentenceChars} caratteri ciascuna, a partire dalle righe numerate del riepilogo della scheda.`,
        `Momento: ${MOMENT_LABELS[request.moment]}.`,
        'Usa solo ciò che è scritto nelle righe. Ogni frase elenca in "lines" i numeri delle righe che la sostengono, per esempio [3, 4]; non scrivere i numeri delle righe nel testo.',
        'Se le righe sono molte, raggruppa quelle simili per restare nel numero di frasi. Le righe «Manca» si riportano sempre, anche quando sono le sole righe del riepilogo.',
        'Conserva il ruolo di ogni riga e di ogni data: un valore è un risultato già disponibile, «Richiesta», «Prenotata» ed «Eseguita» in «In sospeso» sono prestazioni ancora senza referto, «Controllo» è un appuntamento in attesa. Ogni data dice che cosa data («registrata il», «iniziata il», «prescritta il», «misurata il», «arrivato il»…): riportala con il suo ruolo e non trasformare una data di registrazione in una data d’inizio. «Da chiarire» riporta due versioni in disaccordo: riportale entrambe senza sceglierne una. Le righe «(da [n])» sono voci che il documento della riga [n] ha portato in scheda.',
        'Copia numeri, dosi, unità e date esattamente come compaiono nelle righe citate. Le date si possono scrivere come GG/MM/AAAA. Non scrivere conteggi in cifre e non fare calcoli.',
        'Un dato che il riepilogo dichiara mancante va detto come non registrato, citando la sua riga «Manca»: per esempio «Le allergie non risultano registrate». Non trasformarlo mai in un negativo clinico come «nessuna allergia».',
        'Riporta e cita: non formulare diagnosi, non suggerire terapie o accertamenti, non ordinare i problemi per gravità.',
        'In "declaredMissing" metti i numeri delle righe «Manca» di cui il testo parla.',
        'Solo se non c’è alcuna riga imposta abstention a "nothing_to_summarize" con sentences e declaredMissing vuoti; altrimenti abstention è "none".',
        'Rispondi solo in JSON secondo lo schema.',
    ].join(' ');
}

function renderLine(line: PatientSummarySynthesisRequest['lines'][number]): string {
    const documents = synthesisDocumentSources(line);
    return `[${line.number}]${line.parent ? ` (da [${line.parent}])` : ''} ${line.text}${documents.length ? ` (fonte: ${documents.join('; ')})` : ''}`;
}

export function patientSummarySynthesisPrompt(request: PatientSummarySynthesisRequest): string {
    const sections = (Object.keys(SUMMARY_SECTION_TITLES) as Array<keyof typeof SUMMARY_SECTION_TITLES>).map(section => {
        const lines = request.lines.filter(line => line.section === section);
        return lines.length ? [`## ${SUMMARY_SECTION_TITLES[section]}`, ...lines.map(renderLine)].join('\n') : null;
    }).filter(Boolean);
    return `${instructions(request)}\n\nRighe del riepilogo:\n${sections.join('\n\n')}`;
}
