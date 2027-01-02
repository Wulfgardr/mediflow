'use client';

import { attestationSchema, sameFact, type Attestation } from './clinical-attestation';
import { ALLERGY_SEVERITY_LABELS, patientAllergySchema, type PatientAllergy } from './patient-allergies';
import { compareTherapies, type TherapyRow } from './domain/documents/therapy-evidence';
import { visitDiagnosisCodes, type CodeCandidate } from './visit-diagnosis-codes';

import { withinReadLimit } from './api-table-response';
import { db, type Patient } from './db';
import { clinicalRichTextToPlainText, isClinicalRichTextBlank, isClinicalRichTextHtml, sanitizeClinicalRichTextHtml } from './clinical-rich-text';
import { cassetteItems } from './agent-cassette-contract';
import { agentBytes, type AgentItemKind } from './agent-cassette-crypto';
import { openAgentVisit, type OpenedAgentVisit } from './agent-cassette-client';
import { newAgentPatientSchema, reviewedAgentApplicationSchema, agentItemDecisionSchema, agentProfileFields, isProfileKind, agentStructuredKind, AGENT_CHART_CHANGED, AGENT_PLAN_VERSION, type ReviewedAgentApplicationInput, type AgentCassetteIndexEntry, type IncomingAgentCassette, type NewAgentPatient,
    type AgentItemDecisionInput, type AgentItemDecision, type AgentCassetteReviewStatus } from './agent-visit-application-contract';
import { collectDossierTaxCodes, diagnosisName, excludedProfessionalCode } from './domain/documents/dossier-import';
import { findSpokenNames, findWrittenTaxCodes, type IdentitySource, type SpokenName, type WrittenTaxCode } from './domain/documents/dossier-identity';
import { prepareTranscript, reviewVisitFact } from './visit-spoken-context';
import { servicePrescriptionCreateSchema } from './api-schemas/prescriptions';
import { birthDateMatchesTaxCode, birthError, isValidItalianTaxCode, taxCodeBirthDetails } from './patient-identity';
import { agentReviewDisplayValue } from './agent-visit-review-labels';
import { PreviewError } from '../components/document-viewer-policy';
import { agentVisitPdfText, type AgentVisitPdf } from './agent-visit-pdf-text';
import { readEncryptedList, UNREADABLE_LIST } from './encrypted-list';
import { desktopProposalItem, desktopProposalOriginSchema, type DesktopProposalOrigin } from './desktop-chat/proposal-intake';

export type AgentVisitDocument = AgentVisitPdf & { id: string; name: string; hash: string };
export type AgentVisitReview = AgentCassetteReviewStatus & { recipientCheck?: number | undefined; visit: Omit<OpenedAgentVisit, 'cassette'> & { cassette: AgentCassetteIndexEntry }; patient: Patient | null; registered?: Patient | undefined; newPatient: NewAgentPatientReview | null; recipient?: AgentVisitRecipient | undefined; choice?: AgentRecipientChoice | undefined;
    attestations?: Map<string, Attestation>; excluded?: Set<string>; attributable?: Map<string, string>; statusMessages?: Map<string, string>;
    candidates?: Map<string, CodeCandidate[]>; therapyRows?: TherapyRow[];
    documents: AgentVisitDocument[]; appliedItemIds: string[]; discardedItemIds: string[]; correctedItemIds: string[]; currentSummary: Map<string, string>; blockers: string[]; proposalBlockers: string[];
    itemBlockers: Map<string, string[]>; itemNeeds: Map<string, AgentPhysicianField[]>; inRecordItemIds: string[] };
type PdfIdentity = { name: string; codes: string[] };
export type AgentPatientIdentity = Pick<NewAgentPatient, 'taxCode' | 'firstName' | 'lastName' | 'namesakes' | 'birthYear'> & { birthDate?: string | undefined };
export type NewAgentPatientReview = {
    proposed: AgentPatientIdentity; ambulatoryId: string; birthDate: string | null;
    physicianTaxCode: string | undefined; pdfIdentities: PdfIdentity[]; sources: IdentitySource[]; otherTaxCodes?: string[] | undefined;
};
export type AgentRecipientChoice = { chartId: string; owners: Partial<Record<string, 'patient' | 'other'>> };
export type AgentVisitRecipient = { choice: AgentRecipientChoice; codes: WrittenTaxCode[]; names: SpokenName[]; sources: IdentitySource[]; own: string; others: string[]; block: string | undefined };
export const depositedWithoutCode = ({ visit: { anchor } }: { visit: Pick<OpenedAgentVisit, 'anchor'> }) => anchor.identifierType === 'none' && anchor.fiscalCode === undefined;
export const agentVisitTakesDrafts = (review: AgentVisitReview) => Boolean(review.newPatient) || depositedWithoutCode(review);

function pdfIdentityBlock({ name, codes }: PdfIdentity, taxCode: string): string | undefined {
    if (codes.length === 1 && codes[0] === taxCode) return;
    return 'Identità da verificare nel PDF ' + name + (codes.length ? ': ' + codes.join(', ') : '.');
}

export const newAgentPatientStarted = ({ taxCode, firstName, lastName, birthDate, birthYear }: AgentPatientIdentity) =>
    Boolean([taxCode, firstName, lastName, birthDate].join('').trim() || birthYear);

export const AGENT_NAME_NEEDED = 'Inserisci nome e cognome per creare la scheda.';
export function newAgentPatientBlock(review: NewAgentPatientReview, identity: AgentPatientIdentity): string | undefined {
    const taxCode = identity.taxCode.trim().toUpperCase();
    if (review.otherTaxCodes && !newAgentPatientStarted(identity)) return 'Scegli la scheda del paziente.';
    const { birthDate = null, birthYear = null } = identity, uncoded = review.otherTaxCodes && !taxCode;
    const declared = review.otherTaxCodes && review.proposed.taxCode;
    if (declared ? taxCode !== declared : !uncoded && (taxCode === review.physicianTaxCode || review.otherTaxCodes?.includes(taxCode) || !isValidItalianTaxCode(taxCode))) return 'Controlla il codice fiscale della visita.';
    const block = review.pdfIdentities.map(pdf => pdfIdentityBlock(pdf, taxCode)).find(Boolean);
    if (block) return block;
    if (review.birthDate && !birthDateMatchesTaxCode(taxCode, review.birthDate)) return 'Controlla la data di nascita nei PDF.';
    const lengths = [identity.firstName, identity.lastName].map(name => name.trim().length);
    if (Math.min(...lengths) === 0) return AGENT_NAME_NEEDED;
    if (Math.max(...lengths) > 120) return 'Accorcia nome o cognome: al massimo 120 caratteri.';
    const differs = birthDate ? !birthDateMatchesTaxCode(taxCode, birthDate) : birthYear && taxCodeBirthDetails(taxCode)?.yearSuffix !== birthYear % 100;
    return birthError({ identifierType: uncoded ? 'none' : 'cf', birthDate, birthYear }) ?? (!uncoded && differs ? 'Nascita e codice fiscale non coincidono: controlla.' : undefined);
}

export const AGENT_THERAPY_STATUSES = ['active', 'suspended', 'completed', 'unverified'] as const;
export type AgentPhysicianField = 'status';
export const AGENT_THERAPY_STATUS_NEEDED = 'Il documento non indica lo stato della terapia.';
type ReviewItem = AgentVisitReview['visit']['items'][number] & { attestation?: Attestation };
export const agentItemDecided = (review: Pick<AgentVisitReview, 'appliedItemIds' | 'discardedItemIds'>, itemId: string) =>
    review.appliedItemIds.includes(itemId) || review.discardedItemIds.includes(itemId);
const proposalLabels: Record<string, string> = { allergy: 'l’allergia', therapy: 'la terapia', service: 'la prestazione', diagnosis: 'la diagnosi', exemption: 'l’esenzione', observation: 'l’osservazione', checkup: 'il controllo' };
export const DESKTOP_PROPOSAL_UNREADABLE = 'Proposta della chat non leggibile: scartala.';
export const CHECKUP_SOURCE_UNVERIFIED = 'Controllo senza fonte verificabile: scarta la proposta.';
export const MODEL_HYPOTHESIS_NEEDS_DECISION = 'Decidi una per una le ipotesi del modello.';
export const OBSERVATION_NEEDS_DECISION = 'Decidi una per una le osservazioni.';
export function desktopProposalOrigin(review: Pick<AgentVisitReview, 'desktopChat'>, item: Pick<ReviewItem, 'kind' | 'value'>): DesktopProposalOrigin | null {
    if (!review.desktopChat) return null;
    const parsed = desktopProposalOriginSchema.safeParse(item.value.origin);
    return !['therapy', 'checkup', 'diagnosis'].includes(item.kind) || !parsed.success ? null : parsed.data;
}
export function desktopProvenanceNote(origin: DesktopProposalOrigin): string {
    return origin.basis === 'model' ? 'Proposta della chat desktop: ipotesi del modello, senza riscontro in scheda.'
        : 'Proposta della chat desktop dai fatti in scheda: ' + origin.evidence.join('; ') + '.';
}
const hex = (value: ArrayBuffer) => [...new Uint8Array(value)].map(byte => byte.toString(16).padStart(2, '0')).join('');
const optional = (value?: string) => value || undefined, nullable = (value?: string) => value || null;
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const normalized = (value = '') => value.replace(/\s+/gu, ' ').trim().toLocaleLowerCase('it-IT');
export function agentFields(value: unknown): Record<string, string> {
    return typeof value === 'object' && value ? Object.fromEntries(Object.entries(value).filter(([, entry]) => typeof entry === 'string')) : {};
}
const sourceHash = (item: ReviewItem) => text(agentFields(item.value.source).sha256);
function rawItemValues({ value: { values: value } }: ReviewItem): Record<string, string> {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some(field => typeof field !== 'string')) throw new Error('Proposta non leggibile.');
    return value as Record<string, string>;
}
function values(item: ReviewItem): Record<string, string> {
    const fields = rawItemValues(item);
    return item.kind === 'diagnosis' ? { ...fields, description: diagnosisName(fields.description) } : fields;
}

const documentedBirthDates = ({ text }: AgentVisitDocument) => [...text.matchAll(/\bdata\s+(?:di\s+)?nascita\s*[:.]?\s*(\d{1,2})[./-](\d{1,2})[./-](\d{4})\b/giu)]
        .map(([, day, month, year]) => year + '-' + month.padStart(2, '0') + '-' + day.padStart(2, '0'));

const writtenTexts = (items: readonly ReviewItem[], kind: ReviewItem['kind'], document: string | null): IdentitySource[] =>
    items.filter(item => item.kind === kind).map(item => ({ document, text: clinicalRichTextToPlainText(visitTextContent(item)) })).filter(({ text }) => text);

function visitRecipient(items: readonly ReviewItem[], physician: string | undefined, choice: AgentRecipientChoice = { chartId: '', owners: {} }): AgentVisitRecipient {
    const dictated = writtenTexts(items, 'transcription', null), notes = writtenTexts(items, 'note', 'Nota'), sources = dictated.length ? dictated : notes;
    const codes = findWrittenTaxCodes([...dictated, ...notes]).filter(({ taxCode }) => taxCode !== physician);
    const owned = (owner?: 'patient' | 'other') => codes.map(({ taxCode }) => taxCode).filter(code => choice.owners[code] === owner);
    const [own = '', ...conflicting] = owned('patient');
    const block = owned().length ? 'Indica di chi è il codice fiscale nel testo.'
        : conflicting.length ? 'Due codici fiscali risultano del paziente: correggi una risposta.' : undefined;
    return { choice, codes, names: findSpokenNames(sources), sources, own, others: owned('other'), block };
}

function identitySources(dictated: IdentitySource[], documents: Iterable<AgentVisitDocument>): IdentitySource[] {
    const derived = ['nota-visita.pdf', dictated.length ? 'trascrizione-visita.pdf' : ''];
    return [...dictated, ...[...documents].filter(({ name }) => !derived.includes(name)).map(({ name, text }) => ({ document: name, text }))];
}

const chartCode = ({ identifierType, taxCode }: Patient) => (identifierType ?? 'cf') === 'cf' ? taxCode.trim().toUpperCase() : '';

export async function inspectAgentVisit(row: IncomingAgentCassette, patients: Patient[], physicianTaxCode: string | null, signal: AbortSignal,
    readPdf = agentVisitPdfText, ambulatoryId?: string, choice?: AgentRecipientChoice): Promise<AgentVisitReview> {
    const visit = await openAgentVisit(row);
    signal.throwIfAborted();
    const physician = physicianTaxCode?.trim().toUpperCase();
    const unnamed = depositedWithoutCode({ visit }) ? visitRecipient(visit.items, physician, choice) : undefined;
    const cf = unnamed?.own ?? text(visit.anchor.fiscalCode);
    const blockers: string[] = [], proposalBlockers: string[] = [], statusMessages = new Map<string, string>();
    const closed = row.status === 'closed', { appliedItemIds, discardedItemIds = [], recipientIds = [] } = row;
    const validCode = (code: string) => code === code.toUpperCase() && code !== physician && isValidItalianTaxCode(code);
    const coded = validCode(cf), belongs = (chart: Patient) => coded ? chartCode(chart) === cf
        : unnamed !== undefined && chart.id === unnamed.choice.chartId && !unnamed.others.includes(chartCode(chart));
    let patient: Patient | null = null, registered: Patient | undefined, newAmbulatoryId: string | undefined, recipient: AgentVisitRecipient | undefined;
    if (row.reviewBlock === 'deposit_unverified') blockers.push('Non è stato possibile verificare l’autorizzazione al deposito.');
    const unidentified = row.recipientIds?.length === 0 && !appliedItemIds.length;
    if (appliedItemIds.length || recipientIds.length) {
        registered = recipientIds.length === 1 ? patients.find(chart => chart.id === recipientIds[0]) : undefined;
        if (!recipientIds.length) blockers.push('Per completare una visita già decisa in parte, serve la scheda del paziente.');
        else if (recipientIds.length > 1) blockers.push('Le voci della visita risultano registrate in più schede.');
        else if (!registered) blockers.push('La scheda della visita non è nell’elenco dei pazienti.');
        else if (registered.deletedAt) blockers.push('La scheda della visita è stata eliminata.');
        else if (registered.isArchived) blockers.push('La scheda della visita è archiviata.');
        else if (row.recipientCodeKept === false || !unnamed && (!validCode(chartCode(registered)) || row.recipientCheck && !row.recipientCodeKept && cf !== chartCode(registered))) blockers.push('Controlla il codice fiscale nella scheda della visita.');
        else if (row.recipientCheck && unnamed) {
            if (closed) recipient = unnamed;
            if (unnamed.block) blockers.push(unnamed.block);
            else if (belongs(registered)) patient = registered;
            else blockers.push('I dati della scheda con le voci già registrate sono cambiati. Se è la stessa persona sceglila di nuovo, altrimenti scarta la visita.');
        } else patient = registered;
    } else if (!unidentified && !row.reviewBlock) {
        if (closed) recipient = unnamed;
        const matches = patients.filter(chart => !chart.deletedAt && belongs(chart));
        if (unnamed?.block) blockers.push(unnamed.block);
        else if (matches.length > 1) blockers.push('Più schede hanno questo codice fiscale.');
        else if (matches[0]?.isArchived) blockers.push(coded ? 'La scheda con questo codice fiscale è archiviata.' : 'La scheda della visita è archiviata.');
        else if (matches[0]) patient = matches[0];
        else if (ambulatoryId) newAmbulatoryId = ambulatoryId;
        else blockers.push(coded ? 'Nessuna scheda attiva con questo codice fiscale nell’ambulatorio selezionato.' : unnamed ? 'Scegli la scheda del paziente.' : 'Controlla il codice fiscale della visita.');
    }
    if (patient && !patient.version) blockers.push('Aggiorna la scheda prima di applicare la visita.');
    if (!unidentified && visit.anchor.desktopPatientId !== undefined && visit.anchor.desktopPatientId !== patient?.id) blockers.push('La scheda selezionata al deposito è cambiata.');
    if (!closed) blockers.push('Il deposito della visita non è concluso.');
    const documents = new Map<string, AgentVisitDocument>(), pdfIdentities: PdfIdentity[] = [], deposited = cassetteItems(row);
    for (const item of visit.items.filter(item => item.kind === 'pdf')) {
        const bytes = agentBytes(text(item.value.base64)), name = text(item.value.name);
        try {
            const hash = hex(await crypto.subtle.digest('SHA-256', bytes));
            if (hash !== deposited.find(value => value.id === item.id)?.documentHash) throw new Error('AGENT_PDF_HASH_MISMATCH');
            const read = await readPdf(bytes, signal);
            signal.throwIfAborted();
            documents.set(hash, { ...read, id: item.id, name, hash });
            const codes = [...new Set(collectDossierTaxCodes(read.text).filter(code => code.checksumValid && !excludedProfessionalCode(code)
                && (code.value !== physician || code.role === 'patient_cf')).map(code => code.value))];
            const identity = { name, codes };
            pdfIdentities.push(identity);
            const block = (patient || unidentified) && pdfIdentityBlock(identity, patient ? chartCode(patient) : cf);
            if (block) blockers.push(block);
        } catch (error) {
            if (signal.aborted) throw error;
            const reason = error instanceof PreviewError ? error.message : error instanceof Error ? ({
                AGENT_PDF_HASH_MISMATCH: 'Il file è cambiato.',
                AGENT_PDF_NO_TEXT: 'Una pagina è disponibile solo come immagine.',
                AGENT_PDF_LIMIT: 'Il file supera i limiti di lettura.',
                AGENT_PDF_PASSWORD: 'Il file è protetto da password.',
            }[error.message]) : undefined;
            blockers.push('PDF non verificabile: ' + name + (reason ? '. ' + reason : ''));
        } finally { bytes.fill(0); }
    }
    if (closed && !row.desktopChat && !visit.items.some(item => !agentStructuredKind(item.kind))) blockers.push('Manca una nota, una trascrizione o un PDF.');
    let newPatient: NewAgentPatientReview | null = null;
    const firstVisit = closed && newAmbulatoryId;
    if (firstVisit && discardedItemIds.length) blockers.push('Per completare una visita già decisa in parte, serve la scheda del paziente.');
    else if (firstVisit) {
        const dates = [...new Set([...documents.values()].flatMap(documentedBirthDates))];
        if (dates.length > 1) blockers.push('Controlla la data di nascita nei PDF.');
        newPatient = {
            proposed: { taxCode: cf, firstName: text(visit.anchor.firstName).slice(0, 120), lastName: text(visit.anchor.lastName).slice(0, 120) },
            ambulatoryId: firstVisit, birthDate: dates[0] ?? null, physicianTaxCode: physician, pdfIdentities,
            sources: identitySources(unnamed?.sources ?? writtenTexts(visit.items, 'transcription', null), documents.values()), otherTaxCodes: unnamed?.others,
        };
    }
    const attestations = new Map<string, Attestation>(), excluded = new Set<string>(), attributable = new Map<string, string>();
    const candidates = new Map<string, CodeCandidate[]>(), itemBlockers = new Map<string, string[]>(), itemNeeds = new Map<string, AgentPhysicianField[]>();
    const transcripts = prepareTranscript(visit.items.filter(item => item.kind === 'transcription').map(item => text(item.value.text)));
    const open = visit.items.filter(item => !agentItemDecided({ appliedItemIds, discardedItemIds }, item.id));
    for (const item of open) {
        if (item.kind === 'pdf') continue;
        if (item.kind === 'note' || item.kind === 'transcription') {
            if (!visitTextContent(item)) itemBlockers.set(item.id, [item.kind === 'note' ? 'La nota è vuota.' : 'La trascrizione è vuota.']);
            continue;
        }
        if (item.kind === 'diagnosis') {
            const rawDescription = text(rawItemValues(item).description).replace(/\s+/gu, ' '), cleanedDescription = diagnosisName(rawDescription);
            if (!cleanedDescription || cleanedDescription !== rawDescription) {
                const reason = cleanedDescription
                    ? `La diagnosi contiene riferimenti al documento: correggi in «${cleanedDescription}» prima di registrarla.`
                    : 'Manca il nome della diagnosi. Correggi la proposta o scartala.';
                itemBlockers.set(item.id, [reason]); continue;
            }
        }
        if (row.desktopChat || item.kind === 'checkup') {
            const reason = !row.desktopChat ? CHECKUP_SOURCE_UNVERIFIED
                : desktopProposalItem.safeParse({ kind: item.kind, origin: item.value.origin, values: item.value.values }).success ? null : DESKTOP_PROPOSAL_UNREADABLE;
            if (reason) itemBlockers.set(item.id, [reason]);
            else if (desktopProposalOrigin(row, item)?.basis === 'model' && !proposalBlockers.includes(MODEL_HYPOTHESIS_NEEDS_DECISION)) proposalBlockers.push(MODEL_HYPOTHESIS_NEEDS_DECISION);
            continue;
        }
        const source = documents.get(sourceHash(item));
        const kind = item.kind === 'service' ? 'service_prescription' : item.kind;
        const fact = source && reviewVisitFact(kind, values(item), source.text, text(item.value.quote), source.name, transcripts);
        if (!source || !fact) {
            const label = proposalLabels[item.kind];
            itemBlockers.set(item.id, ['Il passaggio citato non si trova nel PDF: ' + (agentItemCorrectable(item.kind) ? 'correggi ' + label + ' o scartala.' : 'scarta ' + label + '.')]);
            continue;
        }
        if (fact.excluded) excluded.add(item.id);
        if (fact.attribution) attributable.set(item.id, fact.attribution);
        const found = fact.messages.length ? fact.messages : fact.reviewBlockers;
        if (fact.attestation?.status === 'to_verify') attestations.set(item.id, { status: 'to_verify' });
        if (fact.attestation && !fact.excluded && !found.length) {
            const evidence = { attachmentId: source.id, quote: text(item.value.quote) };
            if (fact.attestation.status === 'to_verify') proposalBlockers.push('Scegli come registrare il sospetto.');
            attestations.set(item.id, { ...fact.attestation, evidence });
        }
        if (item.kind === 'diagnosis' && (!found.length || fact.attribution)) {
            delete fact.values.proposedTitle;
            const result = await visitDiagnosisCodes(fact.values, !blockers.length && Boolean(patient), signal);
            if (result?.clear) Object.assign(fact.values, { code: result.clear.code, system: 'ICD-11', proposedTitle: result.clear.title });
            else if (result) {
                candidates.set(item.id, result.options);
                found.push('Scegli il codice o registra solo la descrizione.');
            }
        }
        item.value.values = fact.values;
        if (found.length) itemBlockers.set(item.id, found);
        if (fact.askPhysician.length) {
            itemNeeds.set(item.id, ['status']);
            if (fact.statusMessage) statusMessages.set(item.id, fact.statusMessage);
            proposalBlockers.push(fact.statusMessage || AGENT_THERAPY_STATUS_NEEDED);
        }
    }
    if (open.some(item => item.kind === 'observation')) proposalBlockers.push(OBSERVATION_NEEDS_DECISION);
    const currentSummary = new Map<string, string>(), therapyRows: TherapyRow[] = [];
    const inRecordItemIds = patient ? open.filter(item => agentItemAlreadyInRecord(patient, item, appliedItemIds)).map(item => item.id) : [];
    if (patient) {
        const stored = async <T>(kind: AgentItemKind, table: { query(params: { patientId: string }): { toArray(options: object): Promise<T[]> } }) => !visit.items.some(item => item.kind === kind) ? []
            : withinReadLimit(signal, bounded => table.query({ patientId: patient.id }).toArray({ signal: bounded, rejectAuthUnavailable: true }));
        const [therapies, services, observations, checkups] = await Promise.all([
            stored('therapy', db.therapies), stored('service', db.servicePrescriptions), stored('observation', db.observations), stored('checkup', db.checkups)]);
        const current = therapies.filter(stored => !stored.deletedAt);
        therapyRows.push(...current.map(({ id, drugName, activePrinciple, dosage, status, startDate, version }) => ({ id, drugName, activePrinciple, dosage, status, startDate, version })));
        const status = (value: string) => agentReviewDisplayValue('status', value).toLowerCase();
        const addBlocker = (id: string, message: string) => itemBlockers.set(id, [...(itemBlockers.get(id) ?? []), message]);
        for (const item of visit.items.filter(item => agentStructuredKind(item.kind))) {
            const value = values(item);
            let before: string[] = [];
            if (item.kind === 'therapy') {
                const { matches, equivalent } = compareTherapies(current, value, visitTherapies({ visit, appliedItemIds, discardedItemIds, excluded }, therapyRows, item.id));
                before = matches.map(stored => stored.drugName + ': ' + stored.dosage + ' (' + status(stored.status) + ')');
                if (equivalent) inRecordItemIds.push(item.id);
            }
            if (item.kind === 'service') before = services.filter(stored => normalized(stored.serviceName) === normalized(value.serviceName)).map(stored => stored.serviceName + ' (' + status(stored.status) + ')');
            if (item.kind === 'observation') before = observations.filter(stored => !stored.deletedAt && stored.code === value.code).map(stored => stored.display + ': ' + stored.value + ' ' + stored.unitCode);
            if (item.kind === 'checkup') before = checkups.filter(stored => !stored.deletedAt && stored.status === 'pending'
                && new Date(stored.date).toISOString().slice(0, 10) === value.date).map(stored => stored.title);
            const unreadable = agentUnreadableList({ patient }, item);
            if (unreadable) {
                attributable.delete(item.id);
                if (open.includes(item)) addBlocker(item.id, unreadable);
                currentSummary.set(item.id, 'Dato protetto'); continue;
            }
            const allergies = storedAllergies(patient, item);
            if (allergies?.length) {
                attributable.delete(item.id);
                before = allergies.map(stored => [stored.substance, stored.reaction, stored.severity && ALLERGY_SEVERITY_LABELS[stored.severity]].filter(Boolean).join(', '));
                if (![...row.appliedItemIds, ...discardedItemIds, ...inRecordItemIds].includes(item.id)) addBlocker(item.id, ALLERGY_DETAILS_DIFFER);
            }
            if (item.kind === 'diagnosis') before = (readEncryptedList<NonNullable<Patient['diagnoses']>[number]>(patient.diagnoses) ?? []).filter(stored => stored.code === value.code && stored.system === value.system).map(stored => stored.code + ' ' + stored.description);
            if (item.kind === 'exemption') before = (readEncryptedList<string>(patient.exemptions) ?? []).filter(code => code === value.code);
            currentSummary.set(item.id, before.join('; ') || 'Non presente');
        }
    }
    for (const id of inRecordItemIds) attributable.delete(id);
    return { visit, patient, registered, newPatient, recipient, recipientCheck: row.recipientCheck, choice, attestations, excluded, attributable, statusMessages, candidates, therapyRows, documents: [...documents.values()], appliedItemIds, discardedItemIds, correctedItemIds: row.correctedItemIds ?? [], currentSummary, blockers, proposalBlockers: [...proposalBlockers, ...[...itemBlockers.values()].flat()], itemBlockers, itemNeeds, inRecordItemIds, reviewBlock: row.reviewBlock, agentDisconnected: row.agentDisconnected, desktopChat: row.desktopChat };
}
export async function reopenReviewedAgentItems(review: AgentVisitReview, row: IncomingAgentCassette): Promise<AgentVisitReview['visit']['items'] | null> {
    const visit = await openAgentVisit(row), deposited = cassetteItems(row);
    if (visit.items.length !== review.visit.items.length
        || visit.items.some((item, index) => item.id !== review.visit.items[index]!.id || item.kind !== review.visit.items[index]!.kind)) return null;
    for (const item of visit.items.filter(item => item.kind === 'pdf')) {
        const bytes = agentBytes(text(item.value.base64));
        try {
            if (hex(await crypto.subtle.digest('SHA-256', bytes)) !== deposited.find(value => value.id === item.id)?.documentHash) return null;
        } finally { bytes.fill(0); }
    }
    return visit.items.map((item, index) => item.kind === 'pdf' ? item : review.visit.items[index]!);
}
export type DraftAgentItemDecision = { decision: AgentItemDecision; correction?: Record<string, string> };
export type DraftAgentVisitDecisions = Partial<Record<string, DraftAgentItemDecision>>;

export type AgentPhysicianChoices = Partial<Record<string, Record<string, string>>>;

function visitTherapies(review: Pick<AgentVisitReview, 'visit' | 'appliedItemIds' | 'discardedItemIds' | 'excluded'>, rows: TherapyRow[], itemId: string, drafts: DraftAgentVisitDecisions = {}, choices: AgentPhysicianChoices = {}) {
    return [...rows.filter(row => review.appliedItemIds.includes(row.id)),
        ...review.visit.items.filter(other => other.kind === 'therapy' && other.id !== itemId && !agentItemDecided(review, other.id)
            && !review.excluded?.has(other.id) && drafts[other.id]?.decision !== 'discard').map(other => ({ ...values(other), ...(choices[other.id]?.status && { status: choices[other.id]?.status }), ...drafts[other.id]?.correction }))];
}
export function visitTherapy(review: AgentVisitReview, item: ReviewItem, choices?: AgentPhysicianChoices, drafts?: DraftAgentVisitDecisions) {
    if (item.kind !== 'therapy') return;
    const drug = values(item), rows = review.therapyRows ?? [], status = choices?.[item.id]?.status;
    return compareTherapies(rows, status ? { ...drug, status } : drug, visitTherapies(review, rows, item.id, drafts, choices));
}

const itemChoice = (draft: DraftAgentItemDecision | undefined, chosen: Record<string, string> = {}): Required<DraftAgentItemDecision> =>
    ({ decision: draft?.decision ?? 'keep', correction: draft?.correction ?? chosen });
export function clearVisitItems(review: AgentVisitReview, drafts: DraftAgentVisitDecisions = {}, choices: AgentPhysicianChoices = {}) {
    const deferredItemIds: string[] = [];
    let block: string | undefined;
    const items = review.visit.items.filter(item => {
        if (agentItemDecided(review, item.id)) return false;
        const draft = drafts[item.id], { decision, correction } = itemChoice(draft, choices[item.id]);
        if (decision === 'discard') return true;
        const hypothesis = !draft && desktopProposalOrigin(review, item)?.basis === 'model';
        const observation = item.kind === 'observation';
        const pending = decision === 'correct' && correction.attribution !== 'patient'
            ? review.excluded?.has(item.id) || review.attestations?.get(item.id)?.status === 'to_verify' && !correction.attestation
            : !agentItemForDecision(review, item, decision, correction, drafts, choices);
        if (pending || hypothesis || observation || decision !== 'correct' && visitTherapy(review, item, choices, drafts)?.target) {
            block = hypothesis ? MODEL_HYPOTHESIS_NEEDS_DECISION : block ?? (observation ? OBSERVATION_NEEDS_DECISION : 'Decidi prima le voci segnate.');
            deferredItemIds.push(item.id);
            return false;
        }
        return true;
    });
    if (agentVisitTakesDrafts(review) && !review.appliedItemIds.length && !items.some(item => !agentStructuredKind(item.kind) && drafts[item.id]?.decision !== 'discard'))
        block = review.newPatient ? 'Tieni una nota, una trascrizione o un PDF per creare la scheda.' : 'Tieni la nota o la trascrizione.';
    return { deferredItemIds, block, selected: { ...review, visit: { ...review.visit, items } } };
}

export function agentVisitAwaitsReview(review: AgentVisitReview, identity?: AgentPatientIdentity, drafts: DraftAgentVisitDecisions = {},
    choices: AgentPhysicianChoices = {}): boolean {
    const patientReady = review.newPatient ? identity && !newAgentPatientBlock(review.newPatient, identity) : !identity && review.patient?.version;
    return review.visit.cassette.status === 'closed' && Boolean(patientReady) && !review.blockers.length
        && !clearVisitItems(review, drafts, choices).block && review.visit.items.some(item => !agentItemDecided(review, item.id));
}

export const agentItemAwaitsDecision = (review: AgentVisitReview, itemId: string) =>
    review.visit.cassette.status === 'closed' && review.visit.items.some(item => item.id === itemId) && !agentItemDecided(review, itemId);

export const agentItemCanWrite = (review: AgentVisitReview) => !review.blockers.length && Boolean(review.newPatient || review.patient?.version);
export const agentItemDiscardAdmitted = (review: AgentVisitReview) => !review.reviewBlock && Boolean(review.newPatient || review.patient);

async function currentPatient(review: AgentVisitReview, signal: AbortSignal, instruction: string) {
    if (!review.patient) return null;
    const { id } = review.patient, patient = await withinReadLimit(signal, bounded => db.patients.get(id, { signal: bounded }));
    const expectedCode = review.appliedItemIds.length || depositedWithoutCode(review) ? chartCode(review.patient) : review.visit.anchor.fiscalCode;
    if (!patient?.version || [patient.deletedAt, patient.isArchived, patient.id !== id, chartCode(patient) !== expectedCode].some(Boolean)) return null;
    if (patient.version !== review.patient.version) throw new Error('La scheda è cambiata. ' + instruction);
    return patient;
}

export async function prepareAgentApplication(review: AgentVisitReview, signal: AbortSignal, identity?: AgentPatientIdentity,
    drafts: DraftAgentVisitDecisions = {}, choices: AgentPhysicianChoices = {}, allowGroups = false): Promise<ReviewedAgentApplicationInput | null> {
    const { deferredItemIds, selected: group } = clearVisitItems(review, drafts, choices);
    if (allowGroups && deferredItemIds.length) review = group;
    if (!agentVisitAwaitsReview(review, identity, drafts, choices)) return null;
    const newPatient = identity && review.newPatient && newAgentPatientSchema.parse({ ...identity,
        ambulatoryId: review.newPatient.ambulatoryId, birthDate: identity.birthDate || review.newPatient.birthDate });
    const patient = await currentPatient(review, signal, 'Rileggi le differenze prima di applicare la visita.');
    if (review.patient && !patient) return null;
    const selected: Array<{ item: ReviewItem; corrected: boolean; needs: readonly AgentPhysicianField[] }> = [];
    const decisions: Array<{ itemId: string; decision: AgentItemDecision }> = [];
    for (const item of review.visit.items.filter(item => !agentItemDecided(review, item.id))) {
        const draft = drafts[item.id], { decision, correction } = itemChoice(draft, choices[item.id]);
        if (draft) decisions.push({ itemId: item.id, decision });
        if (decision === 'discard') continue;
        const planned = agentItemForDecision(review, item, decision, correction, drafts, choices);
        if (!planned) return null;
        selected.push(planned);
    }
    const items = selected.map(({ item }) => item);
    if (patient && items.some(item => isProfileKind(item.kind) && agentItemAlreadyInRecord(patient, item, review.appliedItemIds) !== review.inRecordItemIds.includes(item.id))) throw new Error(AGENT_CHART_CHANGED);
    if (!sourcesAvailable(review, items)) return null;
    const profile = withProposedProfile(patient, items, review.appliedItemIds), prepared: unknown[] = [];
    for (const { item, corrected, needs } of selected) {
        signal.throwIfAborted();
        prepared.push(await prepareAgentItem(review, item, profile, corrected, needs));
    }
    signal.throwIfAborted();
    return reviewedAgentApplicationSchema.parse({ planVersion: AGENT_PLAN_VERSION, visitId: review.visit.cassette.id, phase: 'review',
        patientId: patient?.id ?? review.visit.cassette.id, expectedVersion: patient?.version ?? 1, ...(review.recipientCheck && { recipientCheckedAt: review.recipientCheck }),
        ...((deferredItemIds.length || decisions.length && !newPatient) && { applicationId: crypto.randomUUID(), deferredItemIds }),
        ...(newPatient && { newPatient }), ...(decisions.length && { decisions }),
        cassetteRevision: review.visit.cassette.revision, items: prepared });
}

function sourcesAvailable(review: AgentVisitReview, items: ReviewItem[]) {
    const ids = new Set([...review.appliedItemIds, ...items.filter(item => item.kind === 'pdf').map(item => item.id)]);
    for (const { attestation } of items) {
        if (!attestation?.evidence || ids.has(attestation.evidence.attachmentId)) continue;
        if (attestation.status === 'documented') return false;
        delete attestation.evidence;
    }
    return true;
}

type StoredDiagnosis = NonNullable<Patient['diagnoses']>[number];
type ProposedProfile = { allergies: PatientAllergy[] | undefined; diagnoses: StoredDiagnosis[] | undefined; exemptions: string[] | undefined; repeated: Set<string> };
function withProposedProfile(patient: Pick<Patient, 'diagnoses' | 'exemptions' | 'allergies'> | null | undefined, items: ReviewItem[], visitItemIds: string[]): ProposedProfile {
    const allergies = readEncryptedList<PatientAllergy>(patient?.allergies)?.slice();
    const diagnoses = readEncryptedList<StoredDiagnosis>(patient?.diagnoses)?.slice();
    const exemptions = readEncryptedList<string>(patient?.exemptions)?.slice();
    const repeated = new Set<string>(), charted = new Set(diagnoses?.filter(({ id = '' }) => !visitItemIds.includes(id)));
    const enter = <T>(id: string, list: T[] | undefined, present: (row: T) => boolean, row: () => T) => { if (list?.some(present)) repeated.add(id); else list?.push(row()); };
    for (const item of items) {
        if (!isProfileKind(item.kind)) continue;
        const { id, attestation } = item, value = values(item);
        if (item.kind === 'allergy') enter(id, allergies, row => allergyIncluded(row, value), () => patientAllergySchema.parse({ ...value, id, attestation }));
        if (item.kind === 'exemption') enter(id, exemptions, row => row === value.code, () => value.code);
        if (item.kind === 'diagnosis') {
            const { code = '', system = '', description } = value, date = value.date ? new Date(value.date) : null;
            if (!description) throw new Error('Manca il nome della diagnosi.');
            const sameName = (row: StoredDiagnosis) => normalized(row.description) === normalized(description);
            enter(id, diagnoses, row => (code ? row.code === code && row.system === system : !row.code && sameName(row))
                && (charted.has(row) || sameName(row) && Number(row.date) === Number(date)), () => ({ id, ...(attestation && { attestation }), code, system, description, date }));
        }
    }
    return { diagnoses, exemptions, allergies, repeated };
}

export const agentUnreadableList = ({ patient }: Pick<AgentVisitReview, 'patient'>, { kind }: Pick<ReviewItem, 'kind'>) =>
    isProfileKind(kind) && readEncryptedList(patient?.[agentProfileFields[kind]]) === null ? UNREADABLE_LIST[agentProfileFields[kind]] : undefined;
export const agentItemListUnreadable = (...args: Parameters<typeof agentUnreadableList>) => Boolean(agentUnreadableList(...args));

export function agentVisitSources(review: AgentVisitReview) {
    return review.visit.items.flatMap(item => item.kind === 'note' || item.kind === 'transcription' ? [{
        decisions: review.visit.items.flatMap(other => {
            const pending = !agentItemDecided(review, other.id);
            if (!pending && (!sourceHash(item) || sourceHash(item) !== sourceHash(other))) return [];
            const fields = agentFields(other.value.values);
            const label = [fields.drugName, fields.substance, fields.description, fields.title, fields.serviceName, fields.display].find(Boolean);
            const dosage = text(fields.dosage), status = text(fields.status);
            return typeof label === 'string' ? [{ sourceId: item.id, kind: other.kind, quote: text(other.value.quote), label, pending, dosage, ...(status && { status }) }] : [];
        }),
        sourceId: item.id, visitId: review.visit.cassette.id, title: item.kind === 'note' ? 'Nota' : 'Trascrizione',
        date: text(item.value.date) || new Date(review.visit.cassette.depositedAt).toISOString(), text: visitTextContent(item),
    }] : []);
}

function visitTextContent(item: ReviewItem): string {
    const original = typeof item.value.text === 'string' ? item.value.text : '';
    const content = isClinicalRichTextHtml(original) ? sanitizeClinicalRichTextHtml(original) : original;
    return isClinicalRichTextBlank(content) ? '' : content;
}

async function prepareAgentItem(review: AgentVisitReview, item: ReviewItem, profile: ProposedProfile, corrected = false, physicianFields: readonly AgentPhysicianField[] = []): Promise<unknown> {
    const origin = desktopProposalOrigin(review, item);
    const provenance = { visitId: review.visit.cassette.id, source: item.value.source, quote: item.value.quote, ...(origin ? { origin } : {}), ...(corrected ? { corrected: true } : {}),
        ...(physicianFields.length ? { physicianFields } : {}) };
    const base = { id: item.id, kind: item.kind };
    switch (item.kind) {
        case 'note': case 'transcription': {
            const content = visitTextContent(item);
            if (!content) throw new Error('Nota vuota.');
            const title = item.kind === 'note' ? 'Visita' : 'Trascrizione della visita';
            const metadata = { sourceLabel: 'Cassetta della visita', provenance };
            return { ...base, values: {
                title: await db.sealLocalDraft(title), content: await db.sealLocalDraft(content),
                metadata: await db.sealLocalDraft(metadata), date: text(item.value.date) || new Date(review.visit.cassette.depositedAt).toISOString(),
            } };
        }
        case 'pdf': {
            const bytes = agentBytes(text(item.value.base64));
            try {
                const sealed = await db.sealPatientDocumentSource(bytes, text(item.value.name));
                sealed.fileKey.fill(0);
                return { ...base, values: { name: sealed.name, data: sealed.data, size: bytes.length } };
            } finally { bytes.fill(0); }
        }
        case 'therapy': {
            const value = values(item), status = AGENT_THERAPY_STATUSES.find(known => known === value.status);
            if (!status) throw new Error('Stato della terapia da verificare.');
            const data = await db.therapies.prepareWritePayload({ drugName: value.drugName, activePrinciple: optional(value.activePrinciple),
                aic: optional(value.aic), atc: optional(value.atc), dosage: value.dosage, status, startDate: value.startDate ? new Date(value.startDate) : null,
                ...(status !== 'unverified' && value.reportedOn ? { reportedOn: value.reportedOn, reportSource: value.reportSource! } : {}),
                endDate: value.endDate ? new Date(value.endDate) : null, motivation: JSON.stringify(provenance) });
            const therapy = visitTherapy(review, item);
            return { ...base, values: data, ...(therapy?.target && { therapyTarget: therapy.target }), ...(therapy?.equivalent && { inRecord: true }) };
        }
        case 'service': {
            const value = values(item);
            const data = await db.servicePrescriptions.prepareWritePayload({ serviceName: value.serviceName, prescribedAt: new Date(value.prescribedAt),
                category: servicePrescriptionCreateSchema.shape.category.parse(value.category), priority: servicePrescriptionCreateSchema.shape.priority.parse(optional(value.priority)),
                clinicalQuestion: optional(value.clinicalQuestion), requestReference: optional(value.requestReference),
                source: 'document_review', documentRefs: JSON.stringify(provenance) });
            const lineItems = await Promise.all((value.items ?? '').split('\n').map(line => line.trim()).filter(Boolean).map(async serviceName => ({ serviceName: await db.sealLocalDraft(serviceName) })));
            return { ...base, values: { ...data, lineItems } };
        }
        case 'checkup': {
            const value = values(item);
            if (!origin || !value.title?.trim() || !/^\d{4}-\d{2}-\d{2}$/u.test(value.date ?? '')) throw new Error(CHECKUP_SOURCE_UNVERIFIED);
            return { ...base, values: { title: value.title.trim(), date: value.date, notes: await db.sealLocalDraft(desktopProvenanceNote(origin)) } };
        }
        case 'allergy': case 'diagnosis': case 'exemption': {
            const field = agentProfileFields[item.kind], list = profile[field];
            if (!list) throw new Error(UNREADABLE_LIST[field]);
            return { ...base, values: profile.repeated.has(item.id) ? {} : { [field]: await db.sealLocalDraft(list) } };
        }
        case 'observation': {
            const value = values(item);
            return { ...base, values: { codeSystem: 'LOINC', code: value.code, display: value.display, value: value.value,
                unitSystem: 'UCUM', unitCode: value.unitCode, observedAt: value.observedAt, refLow: nullable(value.refLow), refHigh: nullable(value.refHigh), refText: nullable(value.refText), notes: await db.sealLocalDraft(provenance) } };
        }
    }
    throw new Error('Proposta non leggibile.');
}

export const AGENT_CORRECTABLE_FIELDS = {
    therapy: ['drugName', 'activePrinciple', 'dosage', 'status', 'startDate', 'endDate'],
    observation: ['value', 'unitCode', 'observedAt', 'refText'],
    diagnosis: ['description', 'code', 'system', 'date'],
    checkup: ['title', 'date'],
} as const satisfies Partial<Record<ReviewItem['kind'], readonly string[]>>;
export const agentItemCorrectable = (kind: string): kind is keyof typeof AGENT_CORRECTABLE_FIELDS => kind in AGENT_CORRECTABLE_FIELDS;

const DRUG_CODE_FIELDS = ['aic', 'atc'] as const;
export function agentCorrectionDropsDrugCodes(item: ReviewItem, correction: Record<string, string>): boolean {
    if (item.kind !== 'therapy') return false;
    const deposited = values(item);
    return DRUG_CODE_FIELDS.some(field => deposited[field])
        && ['drugName', 'activePrinciple'].some(field => field in correction && normalized(correction[field]) !== normalized(deposited[field]));
}
function correctedValues(item: ReviewItem, correction: Record<string, string>): Record<string, string> {
    const corrected = { ...values(item), ...correction };
    if (item.kind === 'diagnosis') {
        corrected.description = diagnosisName(corrected.description);
        if (Boolean(corrected.code) !== Boolean(corrected.system)) throw new Error('Indica codice e sistema oppure lascia entrambi vuoti.');
    }
    if (agentCorrectionDropsDrugCodes(item, correction)) for (const field of DRUG_CODE_FIELDS) delete corrected[field];
    return corrected;
}
export const ALLERGY_DETAILS_DIFFER = 'La sostanza è già fra le allergie, ma reazione o gravità sono diverse. Aggiorna la voce nella scheda.';
const allergyIncluded = (row: PatientAllergy, value: Record<string, string | undefined>) => normalized(row.substance) === normalized(value.substance)
    && (!value.reaction || normalized(row.reaction ?? '') === normalized(value.reaction)) && (!value.severity || row.severity === value.severity);
const storedAllergies = (patient: Pick<Patient, 'allergies'>, item: ReviewItem) => item.kind !== 'allergy' ? undefined
    : readEncryptedList<PatientAllergy>(patient.allergies)?.filter(row => normalized(row.substance) === normalized(values(item).substance));
function agentItemAlreadyInRecord(patient: Pick<Patient, 'diagnoses' | 'exemptions' | 'allergies'>, item: ReviewItem, visitItemIds: string[]): boolean {
    if (item.kind === 'allergy') return Boolean(storedAllergies(patient, item)?.some(row => allergyIncluded(row, values(item))));
    if (!isProfileKind(item.kind) || item.kind === 'diagnosis' && !values(item).description) return false;
    return withProposedProfile(patient, [item], visitItemIds).repeated.has(item.id);
}
function suppliedPhysicianValues(needs: readonly AgentPhysicianField[], correction: Record<string, string>): Record<string, string> | null {
    if (!needs.length) return {};
    const status = AGENT_THERAPY_STATUSES.find(value => value === correction.status?.trim());
    return status ? { status } : null;
}
export const AGENT_ITEM_IN_RECORD = 'Questa voce è già in scheda: scarta la proposta o modifica la voce dalla scheda.';

function agentItemForDecision(review: AgentVisitReview, original: ReviewItem, decision: 'keep' | 'correct', correction: Record<string, string>, drafts?: DraftAgentVisitDecisions, choices?: AgentPhysicianChoices) {
    const { id, kind } = original, corrected = decision === 'correct', attribution = correction.attribution === 'patient';
    const needs = review.itemNeeds.get(id) ?? [], supplied = suppliedPhysicianValues(needs, correction);
    if (!supplied || agentItemListUnreadable(review, original)) return null;
    if (attribution) {
        if ([!corrected, !review.attributable?.has(id), review.desktopChat].some(Boolean)) return null;
        const status = review.attestations?.get(id)?.status === 'to_verify' ? correction.attestation : 'reported';
        if (status !== 'reported' && status !== 'to_verify') return null;
        const codes = review.candidates?.get(id);
        if (codes) {
            const { code, system } = correction, document = values(original);
            if (![code === '' && system === '', system === 'ICD-11' && codes.some(row => row.code === code),
                code && code === document.code && system === document.system].some(Boolean)) return null;
            Object.assign(supplied, { code, system });
        }
        return { item: { ...original, value: { ...original.value, values: { ...values(original), ...supplied } }, attestation: { status } as const }, corrected, needs };
    }
    if (review.excluded?.has(id) || !corrected && review.itemBlockers.has(id)) return null;
    const allowed: readonly string[] = agentItemCorrectable(kind) ? AGENT_CORRECTABLE_FIELDS[kind] : [];
    if (corrected && !allowed.length) return null;
    const changed = Object.fromEntries(Object.entries(correction).filter(([field]) => allowed.includes(field)).map(([field, value]) => [field, value.trim()]));
    const item = corrected ? { ...original, value: { ...original.value, values: correctedValues(original, changed) } }
        : needs.length ? { ...original, value: { ...original.value, values: { ...values(original), ...supplied } } } : original;
    const proposed = review.attestations?.get(original.id);
    if (!proposed) return visitTherapy(review, item, choices, drafts)?.reason ? null : { item, corrected, needs };
    const chosen = attestationSchema.shape.status.safeParse(correction.attestation).data, status = chosen ?? (proposed.status === 'to_verify' ? undefined : proposed.status);
    if (!status || status === 'documented' && proposed.status !== status) return null;
    const attestation: Attestation | undefined = !sameFact(values(original), values(item)) ? chosen && status !== 'documented' ? { status } : undefined
        : status === 'reported' && proposed.status === 'to_verify' ? { status, by: 'clinician' } : { ...proposed, status };
    return { item: { ...item, ...(attestation && { attestation }) }, corrected, needs };
}

export async function prepareAgentItemDecision(review: AgentVisitReview, itemId: string, decision: AgentItemDecision,
    signal: AbortSignal, correction: Record<string, string> = {}): Promise<AgentItemDecisionInput | null> {
    const original = review.visit.items.find(item => item.id === itemId);
    if (!original || !agentItemAwaitsDecision(review, itemId) || !review.patient) return null;
    const target = { visitId: review.visit.cassette.id, cassetteRevision: review.visit.cassette.revision };
    if (decision === 'discard') return agentItemDecisionSchema.parse({ ...target, decision, itemId, kind: original.kind });
    if (!agentItemCanWrite(review)) return null;
    const planned = agentItemForDecision(review, original, decision, correction);
    if (!planned) return null;
    const { item, corrected, needs } = planned;
    const patient = await currentPatient(review, signal, 'Rileggi la voce prima di decidere.');
    if (!patient) return null;
    if (agentItemAlreadyInRecord(patient, item, review.appliedItemIds) || storedAllergies(patient, item)?.length) throw new Error(AGENT_ITEM_IN_RECORD);
    if (!sourcesAvailable(review, [item])) return null;
    const profile = withProposedProfile(patient, [item], review.appliedItemIds);
    const prepared = await prepareAgentItem(review, item, profile, corrected, needs);
    signal.throwIfAborted();
    return agentItemDecisionSchema.parse({ ...target, decision, patientId: patient.id, expectedVersion: patient.version, ...(review.recipientCheck && { recipientCheckedAt: review.recipientCheck }), item: prepared });
}
