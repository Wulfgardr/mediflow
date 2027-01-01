import { emissionPlan, emissionUnit, renderEmissionPlan, type EmissionPart, type EmissionPlan } from '../../ai-preparation/emission-plan';
import { parseStepReference, type DossierStepEntriesRequest } from './dossier-step-entries-contract';

const INSTRUCTIONS = [
    'Prepara per il medico le voci cliniche di un documento sanitario, leggendo tutti i passi.',
    'Ogni passo ha un riferimento fra parentesi quadre, per esempio [2.3]. Usa solo i riferimenti presenti.',
    'Estrai i fatti clinici distinti: diagnosi (kind "diagnosis"), farmaci compresi quelli dei familiari (kind "therapy"), prestazioni e accertamenti (kind "service_prescription"), sintomi ed eventi rilevanti (kind "anamnesis").',
    'concept è il nome specifico del farmaco, della diagnosi, del sintomo o della prestazione, scritto come nel testo, senza dose. Per diagnosis scrivi in concept solo il nome clinico conciso della condizione, senza date né provenienza. Non includere «Documentato …; data del documento …».',
    'subject è "patient" oppure la parentela della persona a cui appartiene il fatto: mother, father, spouse, son, daughter, brother, sister, other_relative, companion.',
    'reportedBy è chi riferisce il fatto: "physician", "patient", la parentela specifica oppure "unspecified". Chi racconta può parlare di un\'altra persona.',
    'Riporta la conclusione più recente per ciascuna decisione. Un\'indicazione sostituita resta nel suo contesto storico: non inventare una sospensione se la fonte non la dichiara.',
    'Stati: una diagnosi confermata è "present", una esclusa è "negated". Un sintomo descritto è "present". Un farmaco assunto è "present"; interrotto è "suspended".',
    '"performed" vale solo per un accertamento svolto. Per un ordine firmato o un inizio futuro concordato usa "decided"; per una possibilità condizionata "hypothetical"; per una scelta rimandata "to_evaluate"; per una richiesta ritirata "cancelled".',
    'Usa "undecided_by_source" se le fonti sono inconciliabili o il dato indispensabile è illeggibile. Non indovinare dosi.',
    'documentDate è la data di chiusura del documento; eventDate è il giorno del fatto, del cambio o della prestazione programmata. Usa AAAA-MM-GG solo per date scritte nei passi citati, altrimenti stringa vuota.',
    'dose riporta solo una quantità scritta nei passi e pertinente allo stato finale; stringa vuota quando non è risolta.',
    'steps contiene i riferimenti minimi che insieme sostengono concetto, soggetto, stato, data e dose, senza parentesi: per esempio ["2.5", "3.3"].',
    'Se il documento non contiene fatti clinici, è illeggibile o riguarda più assistiti, imposta abstention a "no_clinical_facts", "unreadable" o "multiple_patients" e lascia entries vuoto; altrimenti abstention è "none".',
    'Rispondi solo in JSON secondo lo schema.',
].join(' ');

export const hasShortStepReferences = (steps: DossierStepEntriesRequest['steps']): boolean =>
    steps.every(({ ref }) => parseStepReference(ref)?.sourceSha256 === null);

export function dossierStepEntriesPlan(request: DossierStepEntriesRequest): EmissionPlan {
    if (!hasShortStepReferences(request.steps)) throw new Error('dossier_step_ref_invalid');
    const parts: EmissionPart[] = [INSTRUCTIONS];
    if (request.documentType) parts.push('\nTipo di documento: ', emissionUnit(request.documentType), '.');
    if (request.documentDate) parts.push(request.documentType ? ' ' : '\n', 'Data del documento verificata: ', emissionUnit(request.documentDate), '.');
    parts.push('\nPassi del documento:');
    for (const step of request.steps) parts.push(`\n[${step.ref}] `, emissionUnit(step.text));
    return emissionPlan(parts);
}

export function dossierStepEntriesPrompt(request: DossierStepEntriesRequest): string {
    return renderEmissionPlan(dossierStepEntriesPlan(request));
}
