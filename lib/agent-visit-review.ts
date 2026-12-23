'use client';

import { attestationSchema, sameFact, type Attestation } from './clinical-attestation';
import { ALLERGY_SEVERITY_LABELS, patientAllergySchema, type PatientAllergy } from './patient-allergies';
import { compareTherapies, type TherapyRow } from './domain/documents/therapy-evidence';
import { visitDiagnosisCodes, type CodeCandidate } from './visit-diagnosis-codes';

import { db, type Patient } from './db';
import { clinicalRichTextToPlainText, isClinicalRichTextBlank, isClinicalRichTextHtml, sanitizeClinicalRichTextHtml } from './clinical-rich-text';
import { cassetteItems } from './agent-cassette-contract';
import { agentBytes } from './agent-cassette-crypto';
import { openAgentVisit, type OpenedAgentVisit } from './agent-cassette-client';
import { newAgentPatientSchema, reviewedAgentApplicationSchema, agentItemDecisionSchema, agentProfileFields, isProfileKind, agentStructuredKind, AGENT_CHART_CHANGED, type ReviewedAgentApplicationInput, type AgentCassetteIndexEntry, type IncomingAgentCassette, type NewAgentPatient,
    type AgentItemDecisionInput, type AgentItemDecision, type AgentCassetteReviewStatus } from './agent-visit-application-contract';
import { collectDossierTaxCodes, diagnosisName, excludedProfessionalCode } from './domain/documents/dossier-import';
import type { IdentitySource } from './domain/documents/dossier-identity';
import { reviewAgentFact } from './agent-visit-facts';
import { servicePrescriptionCreateSchema } from './api-schemas/prescriptions';
import { birthDateMatchesTaxCode, isValidItalianTaxCode } from './patient-identity';
import { agentReviewDisplayValue } from './agent-visit-review-labels';
import { PreviewError } from '../components/document-viewer-policy';
import { agentVisitPdfText, type AgentVisitPdf } from './agent-visit-pdf-text';
import { readEncryptedList, UNREADABLE_LIST } from './encrypted-list';
import { desktopProposalItem, desktopProposalOriginSchema, type DesktopProposalOrigin } from './desktop-chat/proposal-intake';

export type AgentVisitDocument = AgentVisitPdf & { id: string; name: string; hash: string };
export type AgentVisitReview = AgentCassetteReviewStatus & { visit: Omit<OpenedAgentVisit, 'cassette'> & { cassette: AgentCassetteIndexEntry }; patient: Patient | null; newPatient: NewAgentPatientReview | null;
    attestations?: Map<string, Attestation>;
    excluded?: Set<string>;
    candidates?: Map<string, CodeCandidate[]>;
    therapyRows?: TherapyRow[];
    documents: AgentVisitDocument[]; appliedItemIds: string[]; discardedItemIds: string[]; correctedItemIds: string[]; currentSummary: Map<string, string>; blockers: string[]; proposalBlockers: string[];
    itemBlockers: Map<string, string[]>; itemNeeds: Map<string, AgentPhysicianField[]>; inRecordItemIds: string[] };
type PdfIdentity = { name: string; codes: string[] };
export type AgentPatientIdentity = Pick<NewAgentPatient, 'taxCode' | 'firstName' | 'lastName' | 'namesakes'>;
export type NewAgentPatientReview = {
    proposed: AgentPatientIdentity;
    ambulatoryId: string;
    birthDate: string | null;
    physicianTaxCode: string | undefined;
    pdfIdentities: PdfIdentity[];
    sources: IdentitySource[];
};

function pdfIdentityBlock({ name, codes }: PdfIdentity, taxCode: string): string | undefined {
    if (codes.length === 1 && codes[0] === taxCode) return;
    return 'Identità da verificare nel PDF ' + name + (codes.length ? ': ' + codes.join(', ') : '.');
}

export function newAgentPatientBlock(review: NewAgentPatientReview, identity: AgentPatientIdentity): string | undefined {
    const taxCode = identity.taxCode.trim().toUpperCase();
    if (taxCode === review.physicianTaxCode || !isValidItalianTaxCode(taxCode)) return 'Controlla il codice fiscale della visita.';
    for (const pdf of review.pdfIdentities) {
        const block = pdfIdentityBlock(pdf, taxCode);
        if (block) return block;
    }
    if (review.birthDate && !birthDateMatchesTaxCode(taxCode, review.birthDate)) return 'Controlla la data di nascita nei PDF.';
    const lengths = [identity.firstName, identity.lastName].map(name => name.trim().length);
    if (Math.min(...lengths) === 0) return 'Inserisci nome e cognome per creare la scheda.';
    if (Math.max(...lengths) > 120) return 'Accorcia nome o cognome: al massimo 120 caratteri.';
    return undefined;
}

export const AGENT_THERAPY_STATUSES = ['active', 'suspended', 'completed', 'unverified'] as const;
const AGENT_PHYSICIAN_FIELD_VALUES = { status: AGENT_THERAPY_STATUSES } as const;
export type AgentPhysicianField = keyof typeof AGENT_PHYSICIAN_FIELD_VALUES;
export const AGENT_THERAPY_STATUS_NEEDED = 'Il documento non indica lo stato della terapia.';
type ReviewItem = AgentVisitReview['visit']['items'][number] & { attestation?: Attestation };
export const agentItemDecided = (review: Pick<AgentVisitReview, 'appliedItemIds' | 'discardedItemIds'>, itemId: string) =>
    review.appliedItemIds.includes(itemId) || review.discardedItemIds.includes(itemId);
const proposalLabels: Record<string, string> = { allergy: 'l’allergia', therapy: 'la terapia', service: 'la prestazione', diagnosis: 'la diagnosi', exemption: 'l’esenzione', observation: 'l’osservazione', checkup: 'il controllo' };
export const DESKTOP_PROPOSAL_UNREADABLE = 'Proposta della chat non leggibile: scartala.';
export const CHECKUP_SOURCE_UNVERIFIED = 'Controllo senza fonte verificabile: scarta la proposta.';
export const MODEL_HYPOTHESIS_NEEDS_DECISION = 'Decidi una per una le ipotesi del modello.';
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
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const normalized = (value: string) => value.replace(/\s+/gu, ' ').trim().toLocaleLowerCase('it-IT');
function sourceHash(item: OpenedAgentVisit['items'][number]): string {
    const source = item.value.source;
    return source && typeof source === 'object' && !Array.isArray(source) ? text((source as Record<string, unknown>).sha256) : '';
}
function rawItemValues(item: OpenedAgentVisit['items'][number]): Record<string, string> {
    const value = item.value.values;
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some(field => typeof field !== 'string')) throw new Error('Proposta non leggibile.');
    return value as Record<string, string>;
}
function values(item: OpenedAgentVisit['items'][number]): Record<string, string> {
    const fields = rawItemValues(item);
    return item.kind === 'diagnosis' ? { ...fields, description: diagnosisName(fields.description) } : fields;
}

function documentedBirthDates(text: string): string[] {
    return [...text.matchAll(/\bdata\s+(?:di\s+)?nascita\s*[:.]?\s*(\d{1,2})[./-](\d{1,2})[./-](\d{4})\b/giu)]
        .map(([, day, month, year]) => year + '-' + month.padStart(2, '0') + '-' + day.padStart(2, '0'));
}

function identitySources(items: readonly ReviewItem[], documents: Iterable<AgentVisitDocument>): IdentitySource[] {
    const dictated = items.filter(item => item.kind === 'transcription').map(item => clinicalRichTextToPlainText(visitTextContent(item))).filter(Boolean);
    const derived = ['nota-visita.pdf', dictated.length ? 'trascrizione-visita.pdf' : ''];
    return [...dictated.map(text => ({ document: null, text })),
        ...[...documents].filter(({ name }) => !derived.includes(name)).map(({ name, text }) => ({ document: name, text }))];
}

export async function inspectAgentVisit(row: IncomingAgentCassette, patients: Patient[], physicianTaxCode: string | null, signal: AbortSignal,
    readPdf = agentVisitPdfText, ambulatoryId?: string): Promise<AgentVisitReview> {
    const visit = await openAgentVisit(row);
    signal.throwIfAborted();
    const cf = text(visit.anchor.fiscalCode);
    const physician = physicianTaxCode?.trim().toUpperCase();
    const blockers: string[] = [], proposalBlockers: string[] = [];
    const validCf = cf === cf.toUpperCase() && cf !== physician && isValidItalianTaxCode(cf);
    const matches = validCf ? patients.filter(patient => !patient.deletedAt && (patient.identifierType ?? 'cf') === 'cf'
        && patient.taxCode.trim().toUpperCase() === cf) : [];
    const patient = matches.length === 1 && !matches[0].isArchived ? matches[0] : null;
    if (visit.anchor.desktopPatientId !== undefined && visit.anchor.desktopPatientId !== patient?.id) {
        blockers.push('La scheda selezionata al deposito è cambiata.');
    }
    const closed = row.status === 'closed';
    if (!closed) blockers.push('Il deposito della visita non è concluso.');
    if (row.reviewBlock === 'deposit_unverified') blockers.push('Non è stato possibile verificare l’autorizzazione al deposito.');
    const createsPatient = !matches.length && Boolean(ambulatoryId);
    if (!validCf && !createsPatient) blockers.push('Controlla il codice fiscale della visita.');
    else if (matches.length > 1) blockers.push('Più schede hanno questo codice fiscale.');
    else if (matches[0]?.isArchived) blockers.push('La scheda con questo codice fiscale è archiviata.');
    else if (!patient && !ambulatoryId) blockers.push('Nessuna scheda attiva con questo codice fiscale nell’ambulatorio selezionato.');
    else if (patient && !patient.version) blockers.push('Aggiorna la scheda prima di applicare la visita.');
    const documents = new Map<string, AgentVisitDocument>();
    const pdfIdentities: PdfIdentity[] = [];
    const deposited = cassetteItems(row);
    for (const item of visit.items.filter(item => item.kind === 'pdf')) {
        const bytes = agentBytes(text(item.value.base64));
        const name = text(item.value.name);
        try {
            const hash = hex(await crypto.subtle.digest('SHA-256', bytes));
            if (hash !== deposited.find(value => value.id === item.id)?.documentHash) throw new Error('AGENT_PDF_HASH_MISMATCH');
            const read = await readPdf(bytes, signal);
            signal.throwIfAborted();
            documents.set(hash, { ...read, id: item.id, name, hash });
            const codes = collectDossierTaxCodes(read.text);
            const patientCodes = [...new Set(codes.filter(code => code.checksumValid && !excludedProfessionalCode(code)
                && (code.value !== physician || code.role === 'patient_cf')).map(code => code.value))];
            const identity = { name, codes: patientCodes };
            pdfIdentities.push(identity);
            const block = pdfIdentityBlock(identity, cf);
            if (!createsPatient && block) blockers.push(block);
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
    const discardedItemIds = row.discardedItemIds ?? [];
    if (closed && !row.desktopChat && !visit.items.some(item => ['pdf', 'note', 'transcription'].includes(item.kind))) {
        blockers.push('Manca una nota, una trascrizione o un PDF.');
    }
    let newPatient: NewAgentPatientReview | null = null;
    const partlyDecided = row.appliedItemIds.length > 0 || discardedItemIds.length > 0;
    if (closed && createsPatient && partlyDecided) {
        blockers.push('Per completare una visita già decisa in parte, serve la scheda del paziente.');
    }
    if (closed && createsPatient && ambulatoryId && !partlyDecided) {
        const dates = [...new Set([...documents.values()].flatMap(doc => documentedBirthDates(doc.text)))];
        if (dates.length > 1) blockers.push('Controlla la data di nascita nei PDF.');
        newPatient = {
            proposed: { taxCode: cf, firstName: text(visit.anchor.firstName).slice(0, 120), lastName: text(visit.anchor.lastName).slice(0, 120) },
            ambulatoryId, birthDate: dates[0] ?? null, physicianTaxCode: physician, pdfIdentities, sources: identitySources(visit.items, documents.values()),
        };
    }
    const attestations = new Map<string, Attestation>();
    const excluded = new Set<string>();
    const candidates = new Map<string, CodeCandidate[]>();
    const itemBlockers = new Map<string, string[]>();
    const itemNeeds = new Map<string, AgentPhysicianField[]>();
    for (const item of visit.items) {
        if (row.appliedItemIds.includes(item.id) || discardedItemIds.includes(item.id) || item.kind === 'pdf') continue;
        if (item.kind === 'note' || item.kind === 'transcription') {
            if (!visitTextContent(item)) {
                const reason = item.kind === 'note' ? 'La nota è vuota.' : 'La trascrizione è vuota.';
                itemBlockers.set(item.id, [reason]);
                proposalBlockers.push(reason);
            }
            continue;
        }
        if (item.kind === 'diagnosis') {
            const rawDescription = text(rawItemValues(item).description).replace(/\s+/gu, ' ').trim();
            const cleanedDescription = diagnosisName(rawDescription);
            if (!cleanedDescription || cleanedDescription !== rawDescription) {
                const reason = cleanedDescription
                    ? `La diagnosi contiene riferimenti al documento: correggi in «${cleanedDescription}» prima di registrarla.`
                    : 'Manca il nome della diagnosi. Correggi la proposta o scartala.';
                itemBlockers.set(item.id, [reason]); proposalBlockers.push(reason); continue;
            }
        }
        if (row.desktopChat || item.kind === 'checkup') {
            const reason = !row.desktopChat ? CHECKUP_SOURCE_UNVERIFIED
                : desktopProposalItem.safeParse({ kind: item.kind, origin: item.value.origin, values: item.value.values }).success ? null : DESKTOP_PROPOSAL_UNREADABLE;
            if (reason) { itemBlockers.set(item.id, [reason]); proposalBlockers.push(reason); }
            else if (desktopProposalOrigin(row, item)?.basis === 'model' && !proposalBlockers.includes(MODEL_HYPOTHESIS_NEEDS_DECISION)) {
                proposalBlockers.push(MODEL_HYPOTHESIS_NEEDS_DECISION);
            }
            continue;
        }
        const source = documents.get(sourceHash(item));
        const kind = item.kind === 'service' ? 'service_prescription' : item.kind;
        const fact = source && reviewAgentFact(kind, values(item), source.text, text(item.value.quote), source.name);
        if (fact?.excluded) excluded.add(item.id);
        if (fact?.attestation?.status === 'to_verify' && fact.reviewBlockers.length) {
            attestations.set(item.id, { status: 'to_verify' });
        }
        if (fact?.attestation && source && !fact.excluded && !fact.reviewBlockers.length) {
            const evidence = { attachmentId: source.id, quote: text(item.value.quote) };
            if (fact.attestation.status === 'to_verify') proposalBlockers.push('Scegli come registrare il sospetto.');
            attestations.set(item.id, { ...fact.attestation, evidence });
        }
        const found = fact ? fact.reviewBlockers : ['Il passaggio citato non si trova nel PDF: ' + (agentItemCorrectable(item.kind) ? 'correggi ' + (proposalLabels[item.kind] ?? 'la proposta') + ' o scartala.' : 'scarta ' + (proposalLabels[item.kind] ?? 'la proposta') + '.')];
        if (fact && item.kind === 'diagnosis' && !found.length) {
            delete fact.values.proposedTitle;
            const result = await visitDiagnosisCodes(fact.values, !blockers.length && !found.length && Boolean(patient), signal);
            if (result) {
                candidates.set(item.id, result.options);
                if (result.clear) {
                    fact.values.code = result.clear.code;
                    fact.values.system = 'ICD-11';
                    fact.values.proposedTitle = result.clear.title;
                } else found.push('Scegli il codice o registra solo la descrizione.');
            }
        }
        if (fact) item.value.values = fact.values;
        if (found.length) itemBlockers.set(item.id, found);
        if (fact && fact.askPhysician.length) {
            itemNeeds.set(item.id, fact.askPhysician.filter((field): field is AgentPhysicianField => field in AGENT_PHYSICIAN_FIELD_VALUES));
            proposalBlockers.push(AGENT_THERAPY_STATUS_NEEDED);
        }
        proposalBlockers.push(...found);
    }
    for (const item of visit.items) {
        if (!isProfileKind(item.kind) || !agentItemListUnreadable({ patient }, item)) continue;
        if (row.appliedItemIds.includes(item.id) || discardedItemIds.includes(item.id)) continue;
        const reason = UNREADABLE_LIST[agentProfileFields[item.kind]];
        itemBlockers.set(item.id, [...(itemBlockers.get(item.id) ?? []), reason]);
        if (!proposalBlockers.includes(reason)) proposalBlockers.push(reason);
    }
    const currentSummary = new Map<string, string>();
    const inRecordItemIds = patient ? visit.items.filter(item => !row.appliedItemIds.includes(item.id) && !discardedItemIds.includes(item.id)
        && agentItemAlreadyInRecord(patient, item, row.appliedItemIds)).map(item => item.id) : [];
    const therapyRows: TherapyRow[] = [];
    if (patient) {
        const [therapies, services, observations, checkups] = await Promise.all([
            visit.items.some(item => item.kind === 'therapy') ? db.therapies.query({ patientId: patient.id }).toArray({ signal, rejectAuthUnavailable: true }) : [],
            visit.items.some(item => item.kind === 'service') ? db.servicePrescriptions.query({ patientId: patient.id }).toArray({ signal, rejectAuthUnavailable: true }) : [],
            visit.items.some(item => item.kind === 'observation') ? db.observations.query({ patientId: patient.id }).toArray({ signal, rejectAuthUnavailable: true }) : [],
            visit.items.some(item => item.kind === 'checkup') ? db.checkups.query({ patientId: patient.id }).toArray({ signal, rejectAuthUnavailable: true }) : [],
        ]);
        const current = therapies.filter(stored => !stored.deletedAt);
        therapyRows.push(...current.map(({ id, drugName, activePrinciple, dosage, status, startDate, version }) => ({ id, drugName, activePrinciple, dosage, status, startDate, version })));
        const status = (value: string) => agentReviewDisplayValue('status', value).toLowerCase();
        for (const item of visit.items.filter(item => agentStructuredKind(item.kind))) {
            const value = values(item);
            let before: string[] = [];
            if (item.kind === 'therapy') {
                const { matches, equivalent } = compareTherapies(current, value, visitTherapies({ visit, appliedItemIds: row.appliedItemIds, discardedItemIds, excluded }, therapyRows, item.id));
                before = matches.map(stored => stored.drugName + ': ' + stored.dosage + ' (' + status(stored.status) + ')');
                if (equivalent) inRecordItemIds.push(item.id);
            }
            if (item.kind === 'service') before = services.filter(stored => normalized(stored.serviceName) === normalized(value.serviceName ?? '')).map(stored => stored.serviceName + ' (' + status(stored.status) + ')');
            if (item.kind === 'observation') before = observations.filter(stored => !stored.deletedAt && stored.code === value.code).map(stored => stored.display + ': ' + stored.value + ' ' + stored.unitCode);
            if (item.kind === 'checkup') before = checkups.filter(stored => !stored.deletedAt && stored.status === 'pending'
                && new Date(stored.date).toISOString().slice(0, 10) === value.date).map(stored => stored.title);
            if (agentItemListUnreadable({ patient }, item)) { currentSummary.set(item.id, 'Dato protetto'); continue; }
            const allergies = storedAllergies(patient, item);
            if (allergies?.length) {
                before = allergies.map(stored => [stored.substance, stored.reaction, stored.severity && ALLERGY_SEVERITY_LABELS[stored.severity]].filter(Boolean).join(', '));
                if (![...row.appliedItemIds, ...discardedItemIds, ...inRecordItemIds].includes(item.id)) {
                    itemBlockers.set(item.id, [...(itemBlockers.get(item.id) ?? []), ALLERGY_DETAILS_DIFFER]);
                    proposalBlockers.push(ALLERGY_DETAILS_DIFFER);
                }
            }
            if (item.kind === 'diagnosis') before = (readEncryptedList<NonNullable<Patient['diagnoses']>[number]>(patient.diagnoses) ?? []).filter(stored => stored.code === value.code && stored.system === value.system).map(stored => stored.code + ' ' + stored.description);
            if (item.kind === 'exemption') before = (readEncryptedList<string>(patient.exemptions) ?? []).filter(code => code === value.code);
            currentSummary.set(item.id, before.join('; ') || 'Non presente');
        }
    }
    return { visit, patient, newPatient, attestations, excluded, candidates, therapyRows, documents: [...documents.values()], appliedItemIds: row.appliedItemIds, discardedItemIds, correctedItemIds: row.correctedItemIds ?? [], currentSummary, blockers, proposalBlockers, itemBlockers, itemNeeds, inRecordItemIds, reviewBlock: row.reviewBlock, agentDisconnected: row.agentDisconnected, desktopChat: row.desktopChat };
}
export async function reopenReviewedAgentItems(review: AgentVisitReview, row: IncomingAgentCassette): Promise<AgentVisitReview['visit']['items'] | null> {
    const visit = await openAgentVisit(row);
    const deposited = cassetteItems(row);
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

export function clearVisitItems(review: AgentVisitReview, drafts: DraftAgentVisitDecisions = {}, choices: AgentPhysicianChoices = {}) {
    const deferredItemIds: string[] = [];
    let block: string | undefined;
    let hasDocument = false;
    const items = review.visit.items.filter(item => {
        if (agentItemDecided(review, item.id)) return false;
        const draft = review.newPatient && drafts[item.id];
        if (draft?.decision === 'discard') return true;
        const hypothesis = !draft && desktopProposalOrigin(review, item)?.basis === 'model';
        const therapy = visitTherapy(review, item, choices, drafts);
        const pending = review.attestations?.get(item.id)?.status === 'to_verify' && !(draft?.correction ?? choices[item.id])?.attestation;
        if (pending || review.excluded?.has(item.id) || draft?.decision !== 'correct' && (therapy?.target || therapy?.reason || hypothesis || review.itemBlockers.has(item.id)
            || !suppliedPhysicianValues(review.itemNeeds.get(item.id) ?? [], draft?.correction ?? choices[item.id] ?? {}))) {
            block = hypothesis ? MODEL_HYPOTHESIS_NEEDS_DECISION : block ?? 'Decidi prima le voci segnate.';
            deferredItemIds.push(item.id);
            return false;
        }
        if (!agentStructuredKind(item.kind)) hasDocument = true;
        return true;
    });
    if (review.newPatient && !hasDocument) block = 'Tieni una nota, una trascrizione o un PDF per creare la scheda.';
    return { deferredItemIds, block, selected: { ...review, visit: { ...review.visit, items } } };
}

export function agentVisitAwaitsReview(review: AgentVisitReview, identity?: AgentPatientIdentity, drafts: DraftAgentVisitDecisions = {},
    choices: AgentPhysicianChoices = {}): boolean {
    const patientReady = review.newPatient ? identity && !newAgentPatientBlock(review.newPatient, identity) : !identity && review.patient?.version;
    return review.visit.cassette.status === 'closed' && Boolean(patientReady) && !review.blockers.length
        && !clearVisitItems(review, drafts, choices).block && review.visit.items.some(item => !agentItemDecided(review, item.id));
}

export function agentItemAwaitsDecision(review: AgentVisitReview, itemId: string): boolean {
    return review.visit.cassette.status === 'closed' && review.visit.items.some(item => item.id === itemId) && !agentItemDecided(review, itemId);
}

export function agentItemCanWrite(review: AgentVisitReview): boolean {
    return !review.blockers.length && Boolean(review.newPatient || review.patient?.version);
}

export function agentItemDiscardAdmitted(review: AgentVisitReview): boolean {
    return !review.reviewBlock && Boolean(review.newPatient || review.patient);
}

export async function prepareAgentApplication(review: AgentVisitReview, signal: AbortSignal, identity?: AgentPatientIdentity,
    drafts: DraftAgentVisitDecisions = {}, choices: AgentPhysicianChoices = {}, allowGroups = false): Promise<ReviewedAgentApplicationInput | null> {
    const { deferredItemIds, selected: group } = clearVisitItems(review, drafts, choices);
    if (allowGroups && deferredItemIds.length) review = group;
    if (!agentVisitAwaitsReview(review, identity, drafts, choices)) return null;
    const newPatient = identity && review.newPatient && newAgentPatientSchema.parse({
        ...identity, ambulatoryId: review.newPatient.ambulatoryId, birthDate: review.newPatient.birthDate,
    });
    const patient = review.patient ? await db.patients.get(review.patient.id, { signal }) : null;
    if (review.patient && (!patient || patient.deletedAt || patient.isArchived
        || patient.taxCode.trim().toUpperCase() !== review.visit.anchor.fiscalCode || !patient.version)) return null;
    if (patient && patient.version !== review.patient?.version) throw new Error('La scheda è cambiata. Rileggi le differenze prima di applicare la visita.');
    const selected: Array<{ item: ReviewItem; corrected: boolean; needs: readonly AgentPhysicianField[] }> = [];
    const decisions: Array<{ itemId: string; decision: AgentItemDecision }> = [];
    for (const item of review.visit.items.filter(item => !agentItemDecided(review, item.id))) {
        const draft = newPatient ? drafts[item.id] : undefined;
        if (draft) decisions.push({ itemId: item.id, decision: draft.decision });
        if (draft?.decision === 'discard') continue;
        const planned = agentItemForDecision(review, item, draft?.decision ?? 'keep', draft?.correction ?? choices[item.id] ?? {}, drafts);
        if (!planned) return null;
        selected.push(planned);
    }
    const items = selected.map(({ item }) => item);
    if (patient && items.some(item => isProfileKind(item.kind) && agentItemAlreadyInRecord(patient, item, review.appliedItemIds) !== review.inRecordItemIds.includes(item.id))) throw new Error(AGENT_CHART_CHANGED);
    if (!sourcesAvailable(review, items)) return null;
    const profile = withProposedProfile(patient, items, review.appliedItemIds);
    const prepared: unknown[] = [];
    for (const { item, corrected, needs } of selected) {
        signal.throwIfAborted();
        prepared.push(await prepareAgentItem(review, item, profile, corrected, needs));
    }
    signal.throwIfAborted();
    return reviewedAgentApplicationSchema.parse({ visitId: review.visit.cassette.id, phase: 'review',
        patientId: patient?.id ?? review.visit.cassette.id, expectedVersion: patient?.version ?? 1,
        ...(deferredItemIds.length ? { applicationId: crypto.randomUUID(), deferredItemIds } : {}),
        ...(newPatient ? { newPatient } : {}),
        ...(decisions.length ? { decisions } : {}),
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

export function agentItemListUnreadable(review: Pick<AgentVisitReview, 'patient'>, item: Pick<ReviewItem, 'kind'>): boolean {
    return isProfileKind(item.kind) && readEncryptedList(review.patient?.[agentProfileFields[item.kind]]) === null;
}

export function agentVisitSources({ visit, appliedItemIds, discardedItemIds }: AgentVisitReview) {
    const decided = new Set([...appliedItemIds, ...discardedItemIds]);
    return visit.items.flatMap(item => item.kind === 'note' || item.kind === 'transcription' ? [{
        decisions: visit.items.flatMap(other => {
            const pending = !decided.has(other.id);
            if (!pending && (!sourceHash(item) || sourceHash(item) !== sourceHash(other))) return [];
            if (!other.value.values) return [];
            if (typeof other.value.values !== 'object' || Array.isArray(other.value.values)) return [];
            const fields = Object.fromEntries(Object.entries(other.value.values));
            const label = fields.drugName || fields.substance || fields.description || fields.title || fields.serviceName || fields.display;
            const dosage = text(fields.dosage), status = text(fields.status);
            return typeof label === 'string' ? [{ sourceId: item.id, kind: other.kind, quote: text(other.value.quote), label, pending, dosage, ...(status && { status }) }] : [];
        }),
        sourceId: item.id, visitId: visit.cassette.id, title: item.kind === 'note' ? 'Nota' : 'Trascrizione',
        date: text(item.value.date) || new Date(visit.cassette.depositedAt).toISOString(), text: visitTextContent(item),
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
            const value = values(item);
            const status = value.status;
            if (status !== 'active' && status !== 'suspended' && status !== 'completed' && status !== 'unverified') throw new Error('Stato della terapia da verificare.');
            const data = await db.therapies.prepareWritePayload({ drugName: value.drugName, activePrinciple: value.activePrinciple || undefined,
                aic: value.aic || undefined, atc: value.atc || undefined, dosage: value.dosage, status, startDate: value.startDate ? new Date(value.startDate) : null,
                ...(status !== 'unverified' && value.reportedOn ? { reportedOn: value.reportedOn, reportSource: value.reportSource! } : {}),
                endDate: value.endDate ? new Date(value.endDate) : null, motivation: JSON.stringify(provenance) });
            const therapy = visitTherapy(review, item);
            return { ...base, values: data, ...(therapy?.target && { therapyTarget: therapy.target }), ...(therapy?.equivalent && { inRecord: true }) };
        }
        case 'service': {
            const value = values(item);
            const data = await db.servicePrescriptions.prepareWritePayload({ serviceName: value.serviceName, prescribedAt: new Date(value.prescribedAt),
                category: servicePrescriptionCreateSchema.shape.category.parse(value.category), priority: servicePrescriptionCreateSchema.shape.priority.parse(value.priority || undefined),
                clinicalQuestion: value.clinicalQuestion || undefined, requestReference: value.requestReference || undefined,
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
                unitSystem: 'UCUM', unitCode: value.unitCode, observedAt: value.observedAt, refLow: value.refLow || null, refHigh: value.refHigh || null, refText: value.refText || null, notes: await db.sealLocalDraft(provenance) } };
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

const DRUG_IDENTITY_FIELDS = ['drugName', 'activePrinciple'] as const;
const DRUG_CODE_FIELDS = ['aic', 'atc'] as const;
export function agentCorrectionDropsDrugCodes(item: ReviewItem, correction: Record<string, string>): boolean {
    if (item.kind !== 'therapy') return false;
    const deposited = values(item);
    return DRUG_CODE_FIELDS.some(field => deposited[field])
        && DRUG_IDENTITY_FIELDS.some(field => field in correction && normalized(correction[field] ?? '') !== normalized(deposited[field] ?? ''));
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
const allergyIncluded = (row: PatientAllergy, value: Record<string, string | undefined>) => normalized(row.substance) === normalized(value.substance ?? '')
    && (!value.reaction || normalized(row.reaction ?? '') === normalized(value.reaction)) && (!value.severity || row.severity === value.severity);
const storedAllergies = (patient: Pick<Patient, 'allergies'>, item: ReviewItem) => item.kind !== 'allergy' ? undefined
    : readEncryptedList<PatientAllergy>(patient.allergies)?.filter(row => normalized(row.substance) === normalized(values(item).substance ?? ''));
function agentItemAlreadyInRecord(patient: Pick<Patient, 'diagnoses' | 'exemptions' | 'allergies'>, item: ReviewItem, visitItemIds: string[]): boolean {
    if (item.kind === 'allergy') return Boolean(storedAllergies(patient, item)?.some(row => allergyIncluded(row, values(item))));
    if (!isProfileKind(item.kind) || item.kind === 'diagnosis' && !values(item).description) return false;
    return withProposedProfile(patient, [item], visitItemIds).repeated.has(item.id);
}
function suppliedPhysicianValues(needs: readonly AgentPhysicianField[], correction: Record<string, string>): Record<string, string> | null {
    const supplied: Record<string, string> = {};
    for (const field of needs) {
        const value = (correction[field] ?? '').trim();
        if (!(AGENT_PHYSICIAN_FIELD_VALUES[field] as readonly string[]).includes(value)) return null;
        supplied[field] = value;
    }
    return supplied;
}
export const AGENT_ITEM_IN_RECORD = 'Questa voce è già in scheda: scarta la proposta o modifica la voce dalla scheda.';

function agentItemForDecision(review: AgentVisitReview, original: ReviewItem, decision: 'keep' | 'correct', correction: Record<string, string>, drafts?: DraftAgentVisitDecisions) {
    if (review.excluded?.has(original.id) || agentItemListUnreadable(review, original)) return null;
    if (decision === 'keep' && review.itemBlockers.get(original.id)?.length) return null;
    const fields = agentItemCorrectable(original.kind) ? AGENT_CORRECTABLE_FIELDS[original.kind] : undefined;
    if (decision === 'correct' && !fields) return null;
    const allowed: readonly string[] = fields ?? [];
    const changed = Object.fromEntries(Object.entries(correction).filter(([field]) => allowed.includes(field)).map(([field, value]) => [field, value.trim()]));
    const needs = review.itemNeeds.get(original.id) ?? [];
    const supplied = suppliedPhysicianValues(needs, correction);
    if (!supplied) return null;
    const item = decision === 'correct' ? { ...original, value: { ...original.value, values: correctedValues(original, changed) } }
        : needs.length ? { ...original, value: { ...original.value, values: { ...values(original), ...supplied } } } : original;
    const proposed = review.attestations?.get(original.id);
    if (!proposed) return visitTherapy(review, item, undefined, drafts)?.reason ? null : { item, corrected: decision === 'correct', needs };
    const chosen = attestationSchema.shape.status.safeParse(correction.attestation).data;
    const status = chosen ?? (proposed.status === 'to_verify' ? undefined : proposed.status);
    if (!status || status === 'documented' && proposed.status !== status) return null;
    const attestation: Attestation | undefined = !sameFact(values(original), values(item)) ? chosen && status !== 'documented' ? { status } : undefined
        : status === 'reported' && proposed.status === 'to_verify' ? { status, by: 'clinician' } : { ...proposed, status };
    return { item: { ...item, ...(attestation && { attestation }) }, corrected: decision === 'correct', needs };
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
    const patient = await db.patients.get(review.patient.id, { signal });
    if (!patient || patient.deletedAt || patient.isArchived || patient.taxCode.trim().toUpperCase() !== review.visit.anchor.fiscalCode || !patient.version) return null;
    if (patient.version !== review.patient.version) throw new Error('La scheda è cambiata. Rileggi la voce prima di decidere.');
    if (agentItemAlreadyInRecord(patient, item, review.appliedItemIds) || storedAllergies(patient, item)?.length) throw new Error(AGENT_ITEM_IN_RECORD);
    if (!sourcesAvailable(review, [item])) return null;
    const profile = withProposedProfile(patient, [item], review.appliedItemIds);
    const prepared = await prepareAgentItem(review, item, profile, corrected, needs);
    signal.throwIfAborted();
    return agentItemDecisionSchema.parse({ ...target, decision, patientId: patient.id, expectedVersion: patient.version, item: prepared });
}
