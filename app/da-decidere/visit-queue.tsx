'use client';

import { statusLabels, attestationLabel, therapyLabel } from '@/lib/clinical-attestation';
import { DiagnosisCodeChoice } from '@/components/diagnosis-code-choice';
import { VisitCoverage } from '@/components/visit-coverage';
import { patientDisplayName } from '@/lib/patient-identity';
import { useRef, useState } from 'react';
import Link from 'next/link';
import { CircleDashed, FileText, Inbox, NotebookPen } from 'lucide-react';
import { AGENT_UNANSWERED, refreshAgentIncoming, applyReviewedAgentVisitAndCreatePatient, applyReviewedAgentVisits, canDiscardIncomingAgentVisit, chooseAgentRecipient, decideAgentVisitItem, discardIncomingAgentVisit, keepNewPatientIdentity, readIncomingAgentPdf, stageNewAgentVisitItem, type agentIncomingSnapshot } from '@/lib/agent-incoming';
import { agentFields, visitTherapy, agentVisitSources, AGENT_CORRECTABLE_FIELDS, AGENT_THERAPY_STATUSES, AGENT_THERAPY_STATUS_NEEDED, MODEL_HYPOTHESIS_NEEDS_DECISION, agentCorrectionDropsDrugCodes, depositedWithoutCode, desktopProposalOrigin, agentItemAwaitsDecision, agentItemCanWrite, agentItemListUnreadable, agentItemDiscardAdmitted, agentItemCorrectable, clearVisitItems, agentVisitAwaitsReview, newAgentPatientBlock, newAgentPatientStarted, type AgentPatientIdentity, type AgentPhysicianChoices, type AgentVisitReview, type DraftAgentItemDecision } from '@/lib/agent-visit-review';
import { agentProfileFields, isProfileKind, agentStructuredKind, type AgentCassetteIndexEntry, type AgentItemDecision } from '@/lib/agent-visit-application-contract';
import { AGENT_DOSAGE_NOT_STATED, agentReviewDay, agentReviewDisplayValue, agentReviewDocumentLabel, agentReviewFieldLabels as fieldLabels,
    agentReviewItemLabels, agentReviewShownFields } from '@/lib/agent-visit-review-labels';
import surface from '@/components/record-surface.module.css';
import DocumentViewer from '@/components/document-viewer';
import { Button } from '@/components/ui/button';
import { InkState } from '@/components/ui/ink-state';
import { useExpiry } from '@/lib/hooks/effects/use-expiry';
import { acknowledgeClinicalWrite, clinicalInkMs } from '@/lib/ui/clinical-tactile';
import { db } from '@/lib/db';
import { captureClientAccountAuthority } from '@/lib/security/client-auth-api';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast-provider';
import css from './da-decidere.module.css';
import { decisionBusy } from './decision-busy';
import { FromChart } from './from-chart';
import { ChartChoice, ChartDetails, namesakeBlock, NewChartDetails, NewPatient } from './new-patient';
import { UNREADABLE_LIST } from '@/lib/encrypted-list';
import { tooltipProps } from '@/lib/ui/tooltip';

type VisitItem = AgentVisitReview['visit']['items'][number];
type Snapshot = ReturnType<typeof agentIncomingSnapshot>;
type DecisionFeedback = DraftAgentItemDecision & {
    review: AgentVisitReview; itemId: string; index: number; current: () => boolean;
    phase: 'saving' | 'committed'; complete: boolean;
};

const committedLabels = { keep: 'In scheda', correct: 'Corretta in scheda', discard: 'Scartata' };

function DecisionStatus({ feedback }: { feedback: DecisionFeedback }) {
    return <span className={css.decisionStatus} data-decision={feedback.phase}>
        <span role="status">{feedback.phase === 'saving' ? 'In salvataggio…' : <InkState state="dry">{committedLabels[feedback.decision]}</InkState>}</span>
    </span>;
}

const SOAP_LABELS: Record<string, string> = { S: 'Soggettivo', O: 'Obiettivo', A: 'Valutazione', P: 'Piano' };
const DATE_FIELDS = new Set(['startDate', 'endDate', 'observedAt', 'date']);

function parseSoapSections(text: string) {
    const parts = text.trim().split(/\n(?=[^\S\n]*[SOAP][^\S\n]*:)/u);
    if (parts.length < 2 || !/^[SOAP][^\S\n]*:/u.test(parts[0]!)) return null;
    return parts.map(part => part.trim());
}

const itemValues = (item: VisitItem) => agentFields(item.value.values);
const headlineField: Record<string, string> = { therapy: 'drugName', allergy: 'substance', service: 'serviceName', diagnosis: 'description', exemption: 'code', observation: 'display', checkup: 'title' };
function proposalHeadline(item: VisitItem, pdfLabels: ReadonlyMap<string, string> = new Map(), values = itemValues(item)): string {
    const { kind } = item, main = values[headlineField[kind]!];
    if (kind === 'pdf' && typeof item.value.name === 'string') return pdfLabels.get(item.value.name) ?? agentReviewDocumentLabel(item.value.name, null);
    if (!main) return agentReviewItemLabels[kind];
    const details: Record<string, (string | undefined)[]> = {
        therapy: [main, values.dosage === AGENT_DOSAGE_NOT_STATED ? '' : values.dosage], diagnosis: [values.code, main], exemption: ['Esenzione ' + main],
        observation: [main, [values.value, values.unitCode].filter(Boolean).join(' ')], checkup: [main, agentReviewDay(values.date ?? '')],
    };
    return (details[kind] ?? [main]).filter(Boolean).join(' · ');
}

const formatDepositTime = new Intl.DateTimeFormat('it-IT', { dateStyle: 'short', timeStyle: 'short' }).format;

function itemSource(item: VisitItem) {
    const { fileName, documentDate } = agentFields(item.value.source);
    const { reportedOn, prescribedAt, observedAt, date } = itemValues(item);
    return fileName ? { fileName, date: [documentDate, reportedOn, prescribedAt, observedAt, date].find(Boolean) } : null;
}

function documentLabels(items: VisitItem[]): Map<string, string> {
    const dates = new Map<string, string | undefined>(), used = new Map<string, number>();
    for (const { kind, value } of items) if (kind === 'pdf' && typeof value.name === 'string') dates.set(value.name, undefined);
    for (const source of items.map(itemSource)) if (source && !dates.get(source.fileName)) dates.set(source.fileName, source.date);
    return new Map([...dates].map(([fileName, date]) => {
        const label = agentReviewDocumentLabel(fileName, date), count = (used.get(label) ?? 0) + 1;
        used.set(label, count);
        return [fileName, count === 1 ? label : `${label} (${count})`];
    }));
}

function CorrectionForm({ item, values, busy, onChange, onCancel, onSave }: {
    item: VisitItem; values: Record<string, string>; busy: boolean; onChange: (values: Record<string, string>) => void;
    onCancel: () => void; onSave: (values: Record<string, string>) => void;
}) {
    const fields = agentItemCorrectable(item.kind) ? AGENT_CORRECTABLE_FIELDS[item.kind] : [];
    const read = (data: FormData) => Object.fromEntries(fields.map(field => [field, String(data.get(field) ?? '')]));
    return <form className={css.correction} onSubmit={event => { event.preventDefault(); onSave(read(new FormData(event.currentTarget))); }}
        onChange={event => onChange(read(new FormData(event.currentTarget)))}
        aria-label={'Correggi ' + agentReviewItemLabels[item.kind].toLowerCase()}>
        {fields.map(field => <label key={field} className={css.correctionField}>
            <span>{fieldLabels[field] ?? field}</span>
            {field === 'status'
                ? <select name={field} defaultValue={values[field] ?? ''} disabled={busy} className="mf-input" required>
                    {values[field] ? null : <option value="" disabled>Scegli</option>}
                    {AGENT_THERAPY_STATUSES.map(status => <option key={status} value={status}>{agentReviewDisplayValue('status', status)}</option>)}
                </select>
                : <input name={field} type={DATE_FIELDS.has(field) ? 'date' : 'text'} disabled={busy} className="mf-input"
                    defaultValue={DATE_FIELDS.has(field) ? (values[field] ?? '').slice(0, 10) : values[field] ?? ''} />}
        </label>)}
        {agentCorrectionDropsDrugCodes(item, values) ? <p className={css.correctionNote}>Senza codice AIC e ATC: valevano per il farmaco depositato.</p> : null}
        <div className={css.itemActions}>
            <Button {...tooltipProps('Chiude la correzione senza modificare la proposta')} variant="text" onClick={onCancel} disabled={busy}>Annulla</Button>
            <Button {...tooltipProps('Tiene la proposta con le correzioni che hai scritto')} variant="secondary" type="submit" disabled={busy}>Tieni corretta</Button>
        </div>
    </form>;
}

function StatusChoice({ item, chosen, busy, onChoose }: { item: VisitItem; chosen: string | undefined; busy: boolean; onChoose: (status: string) => void }) {
    return <fieldset className={css.statusChoice} aria-label={'Stato di ' + proposalHeadline(item)}>
        <legend>{fieldLabels.status}</legend>
        {AGENT_THERAPY_STATUSES.map(status => <label key={status}>
            <input type="radio" name={'stato-' + item.id} value={status} checked={chosen === status} disabled={busy} onChange={() => onChoose(status)} />
            {agentReviewDisplayValue('status', status)}
        </label>)}
    </fieldset>;
}

const draftLabels = { keep: 'Da tenere', correct: 'Correzione da salvare', discard: 'Da scartare' };

export function ItemGestures({ choices, review, item, label, busy, missing, chosen, therapy, draft, onDecide, onCorrect, onUndo }: {
    review: AgentVisitReview; item: VisitItem; label: string; busy: boolean; missing: boolean; chosen?: string; therapy: ReturnType<typeof visitTherapy>; draft?: DraftAgentItemDecision;
    choices?: Record<string, string> | undefined; onDecide: (decision: AgentItemDecision, correction?: Record<string, string>) => void; onCorrect: () => void; onUndo: () => void;
}) {
    if (!agentItemAwaitsDecision(review, item.id)) return null;
    if (draft) return <div className={css.itemActions}>
        <span className={surface.pillNeutral}>{draftLabels[draft.correction?.attribution === 'patient' ? 'keep' : draft.decision]}</span>
        <Button {...tooltipProps('Riporta la proposta allo stato da decidere')} variant="text" disabled={busy} onClick={onUndo}>Annulla scelta</Button>
    </div>;
    const confirm = review.attributable?.get(item.id), cannotWrite = [busy, !agentItemCanWrite(review), review.excluded?.has(item.id)].some(Boolean);
    const unreadable = isProfileKind(item.kind) && agentItemListUnreadable(review, item) && UNREADABLE_LIST[agentProfileFields[item.kind]];
    const canDiscard = canDiscardIncomingAgentVisit(review.visit.cassette) && agentItemDiscardAdmitted(review);
    const source = review.attestations?.get(item.id);
    const needsPdf = !review.newPatient && source?.status === 'documented' && (!chosen || chosen === source.status) && !review.appliedItemIds.includes(source.evidence?.attachmentId ?? '');
    const cannotKeep = [needsPdf, therapy?.reason, review.itemBlockers.has(item.id), item.kind !== 'therapy' && review.inRecordItemIds.includes(item.id), missing].some(Boolean);
    const reasonId = `correggi-${review.visit.cassette.id}-${item.id}`;
    return <div className={css.itemActions} role="group" aria-label={'Decidi ' + label} data-decision-group>
        {needsPdf && <span className={css.correctionNote}>Per tenere la voce con riscontro, applica la visita o tieni prima il PDF.</span>}
        {unreadable ? <span id={reasonId} className={css.correctionNote}>{unreadable}</span> : null}
        <Button {...tooltipProps('Esclude questa proposta: non sarà scritta in cartella')} variant="text" disabled={busy || !canDiscard} onClick={() => onDecide('discard')}>Scarta</Button>
        {agentItemCorrectable(item.kind) ? <Button {...tooltipProps('Apre la proposta per correggerla prima di tenerla')} variant="text" disabled={cannotWrite || Boolean(unreadable)} aria-describedby={unreadable ? reasonId : undefined}
            onClick={onCorrect}>Correggi</Button> : null}
        {confirm ? <Button {...tooltipProps('Registra questa voce come riferita')} variant="secondary"
            disabled={[busy, !agentItemCanWrite(review), missing, review.candidates?.has(item.id) && choices?.code === undefined].some(Boolean)}
            onClick={() => onDecide('correct', { ...choices, attribution: 'patient' })}>{confirm}</Button> :
        <Button {...tooltipProps(therapy?.target ? 'Conferma le modifiche alla terapia esistente' : 'Conferma questa voce')} variant="secondary" disabled={cannotWrite || cannotKeep} onClick={() => onDecide('keep')}>{therapy?.target ? 'Aggiorna la terapia in scheda' : 'Tieni'}</Button>}
    </div>;
}

function focusNextDecision(section: Element | null | undefined) {
    if (document.activeElement && document.activeElement !== document.body && document.activeElement.isConnected) return;
    const next = section?.querySelector<HTMLElement>('[data-decision-group] button:not(:disabled)') ?? document.querySelector<HTMLElement>('[data-decision-group] button:not(:disabled)');
    next?.focus();
}

export const useVisitLabels = () => useState<Record<string, string>>({});

export function VisitQueue({ visits, unreadableVisits, patients, busy: storeBusy, refreshing, error, applicationErrors, drafts, identities, labelState }: Snapshot & { labelState?: ReturnType<typeof useVisitLabels> }) {
    const confirm = useConfirm();
    const { showToast } = useToast();
    const [applying, setApplying] = useState<string | null>(null);
    const [pdf, setPdf] = useState<{ base64: string; name: string } | null>(null);
    const [{ openingPdf, pdfError }, setPdfState] = useState<{ openingPdf?: true; pdfError?: string }>({});
    const [codeChoices, setCodeChoices] = useState<Record<string, { code: string; system: string; selection?: string | undefined }>>({});
    const [correcting, setCorrecting] = useState<{ key: string; values: Record<string, string> } | null>(null);
    const [feedback, setFeedback] = useState<DecisionFeedback | null>(null);
    const liveStatus = useRef<HTMLSpanElement>(null);
    const [notice, setNotice] = useState<{ role: 'status' | 'alert'; text: string } | null>(null);
    const focusNotice = useRef(false);
    useExpiry(feedback?.phase === 'committed' ? feedback : null, setFeedback, clinicalInkMs, acknowledgeClinicalWrite);
    const busy = decisionBusy(storeBusy, feedback);
    const [confirmed, setConfirmed] = useState(new Set<string>());
    const [latest, setLatest] = useState<{ visitId: string; itemId: string } | null>(null);
    const localLabels = useVisitLabels();
    const [labels, setLabels] = labelState ?? localLabels;
    const [chosenStatus, setChosenStatus] = useState<Record<string, string>>({});
    const [openVisit, setOpenVisit] = useState<string | null>();
    const showPdf = async (visitId: string, revision: number, itemId: string) => {
        setPdfState({ openingPdf: true });
        try { setPdf(await readIncomingAgentPdf(visitId, revision, itemId)); setPdfState({}); }
        catch (error) { setPdfState(error instanceof DOMException && error.name === 'AbortError' ? {} : { pdfError: error instanceof Error ? error.message : 'PDF non disponibile.' }); }
    };
    const decide = async (review: AgentVisitReview, itemId: string, decision: AgentItemDecision, correction?: Record<string, string>) => {
        const { id, revision } = review.visit.cassette;
        if (review.newPatient) {
            if (stageNewAgentVisitItem(id, revision, itemId, { decision, correction })) setCorrecting(null);
            return;
        }
        const item = review.visit.items.find(value => value.id === itemId);
        if (!item || busy) return;
        const signal = db.getSessionReadSignal();
        const authorized = captureClientAccountAuthority();
        const saving: DecisionFeedback = { review, itemId, decision, current: () => !signal.aborted && authorized(),
            index: visits.indexOf(review), phase: 'saving', complete: false };
        const section = document.activeElement?.closest('[data-record-tray]');
        setNotice(null);
        setLatest(null);
        setFeedback(saving);
        const decided = await decideAgentVisitItem(review, itemId, decision, correction, receipt => {
            if (!liveStatus.current || !saving.current()) return;
            const complete = ['applied', 'decided'].includes(receipt.visitState);
            setFeedback({ ...saving, correction, phase: 'committed', complete });
            if (correction?.attribution === 'patient') setConfirmed(previous => new Set(previous).add(id + ':' + itemId));
            setLatest({ visitId: id, itemId });
            setCorrecting(null);
            if (complete) setNotice({ role: 'status', text: 'Visita completata e tolta dalla coda.' });
        }).catch(() => null);
        if (decided === null) showToast('La voce non è stata salvata. Riprova.', 'error');
        if (!decided || !saving.current()) setFeedback(current => current === saving ? null : current);
        else requestAnimationFrame(() => focusNextDecision(section));
    };
    const applyVisit = async (review: AgentVisitReview, identity: AgentPatientIdentity | null | undefined, choices: AgentPhysicianChoices) => {
        const { id: visitId, revision } = review.visit.cassette;
        setNotice(null);
        setLatest(null);
        setApplying(visitId);
        const applied = await (identity ? applyReviewedAgentVisitAndCreatePatient({ visitId, revision, identity }, choices) : applyReviewedAgentVisits([visitId], choices)).catch(() => 0);
        setApplying(null);
        focusNotice.current = Boolean(applied);
        setNotice(applied ? { role: 'status', text: clearVisitItems(review, drafts[visitId]?.decisions, choices).deferredItemIds.length ? 'Voci registrate. La visita resta aperta.' : 'Visita applicata e tolta dalla coda.' } : null);
    };
    const discardVisit = async (cassette: AgentCassetteIndexEntry, partlyApplied = false) => {
        const { confirmed } = await confirm({
            title: 'Scartare la visita?', confirmLabel: 'Scarta la visita', tone: 'danger',
            message: partlyApplied
                ? 'La visita uscirà dalla coda. Le voci già in scheda restano salvate.'
                : 'La visita uscirà dalla coda e le sue voci saranno scartate.',
        });
        if (confirmed) await discardIncomingAgentVisit(cassette);
    };
    const listedIds = new Set([...visits.map(({ visit }) => visit.cassette.id), ...unreadableVisits.map(visit => visit.id)]);
    const displayed = [...visits];
    if (feedback?.complete && feedback.current() && !listedIds.has(feedback.review.visit.cassette.id)) displayed.splice(feedback.index, 0, feedback.review);
    const chartVisit = openVisit === undefined ? displayed.find(review => review.patient)?.visit.cassette.id : openVisit;

    return <>
        <span hidden ref={liveStatus} />
        {notice && <p ref={node => { if (focusNotice.current) node?.focus(); focusNotice.current = false; }} tabIndex={-1} role={notice.role} className={css.notice}>
            <InkState state="dry">{notice.text}</InkState>
        </p>}
        {Array.from(applicationErrors, ([id, { message, registered }]) => listedIds.has(id) ? null : registered
            ? <p key={id} role="status" className={css.notice}><InkState state="dry">{message}</InkState></p>
            : <p key={id} role="alert" className={css.alert}>{message}</p>)}
        {pdfError && <p role="alert" className={css.alert}>{pdfError}</p>}
        {![displayed.length, unreadableVisits.length, busy, refreshing, error].some(Boolean) && (
            <section className={surface.tray} data-record-tray="in-arrivo" aria-labelledby="da-decidere-vuoto">
                <div className={`${surface.island} ${css.empty}`}>
                    <div className={surface.islandHeader}>
                        <span className={surface.islandIcon} aria-hidden="true"><Inbox size={15} /></span>
                        <h2 id="da-decidere-vuoto">Nessuna visita in attesa</h2>
                    </div>
                    <p>Le visite depositate da Codex compaiono qui per la conferma prima di entrare in cartella.</p>
                </div>
            </section>
        )}
        {unreadableVisits.map(cassette => {
            const applicationError = applicationErrors.get(cassette.id);
            return <section key={cassette.id} className={surface.tray} aria-label={'Visita ' + cassette.id}>
                <h2 className={surface.zoneTitle}>Visita depositata {formatDepositTime(cassette.depositedAt)}</h2>
                {applicationError && <p role="alert" className={css.alert}>{applicationError.message}</p>}
                <p role="alert" className={css.alert}>Non è stato possibile leggere la visita. Premi Aggiorna per riprovare.</p>
                <Button {...tooltipProps('Toglie la visita dalla coda senza scrivere nulla in cartella')} variant="text" disabled={busy || !canDiscardIncomingAgentVisit(cassette)} onClick={() => { void discardVisit(cassette); }}>Scarta la visita</Button>
            </section>;
        })}
        {displayed.map(review => {
            const { visit, patient, newPatient, recipient } = review, unnamed = depositedWithoutCode(review), chart = patient ?? review.registered, { id, revision } = visit.cassette, target = feedback?.review.visit.cassette;
            const active = target?.id === id && target.revision === revision ? feedback : null;
            const decidedIds = new Set([...review.appliedItemIds, ...review.discardedItemIds]);
            if (active) decidedIds.delete(active.itemId);
            const pending = visit.items.filter(item => !decidedIds.has(item.id)), decided = visit.items.filter(item => decidedIds.has(item.id));
            const left = pending.filter(item => item.id !== active?.itemId).length;
            const pdfItems = visit.items.filter(item => item.kind === 'pdf');
            const pdfByName = new Map(pdfItems.filter(item => typeof item.value.name === 'string').map(item => [String(item.value.name), item.id]));
            const pdfLabels = documentLabels(visit.items);
            const pdfLabel = (name: string) => pdfLabels.get(name) ?? agentReviewDocumentLabel(name, null);
            const headline = (item: VisitItem) => proposalHeadline(item, pdfLabels);
            const notes = pending.filter(item => item.kind === 'note'), transcriptions = pending.filter(item => item.kind === 'transcription');
            const proposals = pending.filter(item => agentStructuredKind(item.kind));
            const applicationError = applicationErrors.get(id), draft = drafts[id];
            const batchError = applicationError?.fromBatch ? applicationError.message : null;
            const itemError = applicationError?.itemId ? applicationError : null;
            const visitError = itemError || batchError ? null : applicationError?.message, retry = visitError === AGENT_UNANSWERED;
            const decisions = draft?.revision === revision ? draft.decisions : {};
            const identityKey = id + ':' + revision, identity = newPatient && (identities[identityKey] ?? newPatient.proposed);
            const identityBlock = newPatient && identity ? newAgentPatientBlock(newPatient, identity) ?? namesakeBlock(patients, identity) : undefined;
            const statusKey = (itemId: string) => identityKey + ':' + itemId;
            const physicianChoices = Object.fromEntries(visit.items.map(({ id }) => [id, { status: chosenStatus[statusKey(id)] ?? '', attestation: labels[statusKey(id)] ?? '' }]));
            const { selected, deferredItemIds, block } = clearVisitItems(review, decisions, physicianChoices);
            const itemBlock = clearVisitItems(selected, decisions, physicianChoices).block
                ?? (block === MODEL_HYPOTHESIS_NEEDS_DECISION || !selected.visit.items.length ? block : undefined);
            const elsewhere = patient && review.choice?.chartId && review.choice.chartId !== patient.id && 'Una voce della visita è già in questa scheda: le altre vanno qui.';
            const actionMessages = [elsewhere, identityBlock, review.blockers.length ? null : itemBlock, visitError].filter((message): message is string => Boolean(message));
            const visitBlockersId = `visita-${id}-dubbi`, actionMessagesId = `visita-${id}-esito`, batchErrorId = `visita-${id}-rifiutata`, chartId = `visita-${id}-destinatario`;
            const actionDescriptions = [batchError && batchErrorId, review.blockers.length && visitBlockersId, actionMessages.length && actionMessagesId, unnamed && chartId].filter(Boolean).join(' ');
            const alerts = (id: string, messages: string[]) => messages.length > 0 && <div id={id} className={`${surface.island} ${css.blockers}`}>
                {messages.map((message, index) => <p role="alert" key={index}>{message}</p>)}
            </div>;
            const isApplicable = !identityBlock && agentVisitAwaitsReview(selected, identity ?? undefined, decisions, physicianChoices);
            const deposited = agentFields(visit.anchor), restored = !canDiscardIncomingAgentVisit(visit.cassette);
            const fiscalCode = restored || review.appliedItemIds.length ? chart?.taxCode : deposited.fiscalCode;
            const visitDay = unnamed && agentFields(visit.items[0]?.value).date, creating = identity && (!recipient || newAgentPatientStarted(identity)) ? identity : undefined;
            const status = visit.cassette.status !== 'closed' ? { label: 'Deposito in corso', pill: surface.pillNeutral }
                : isApplicable && !deferredItemIds.length ? { label: decided.length ? 'Decisa in parte' : identity ? 'Da confermare' : 'Pronta da applicare', pill: surface.pillSuccess }
                : { label: 'Da verificare', pill: surface.pillWarning };
            const contents = [notes.length && 'Nota', transcriptions.length && 'Trascrizione', pdfItems.length && `${pdfItems.length} PDF`,
                proposals.length && (proposals.length === 1 ? '1 proposta' : `${proposals.length} proposte`)].filter(Boolean).join(' · ');
            const itemMessages = (item: VisitItem) => review.itemBlockers.get(item.id)?.map(message => <p key={message} className={css.itemBlocker}>{message}</p>);
            const gestures = (item: VisitItem, therapy?: ReturnType<typeof visitTherapy>) => {
                const key = statusKey(item.id), status = chosenStatus[key], code = codeChoices[key];
                return <>
                    {itemError?.itemId === item.id ? <p role="alert" className={css.itemAlert}>{itemError.message}</p> : null}
                    {active?.itemId === item.id ? <DecisionStatus feedback={active} /> : correcting?.key === key ? null : <ItemGestures chosen={labels[key]} therapy={therapy} review={review} item={item} label={headline(item)} busy={busy} missing={review.itemNeeds.has(item.id) && !status || review.attestations?.get(item.id)?.status === 'to_verify' && !labels[key]} draft={decisions[item.id]}
                        onCorrect={() => setCorrecting({ key, values: itemValues(item) })}
                        onUndo={() => stageNewAgentVisitItem(id, revision, item.id, null)}
                        choices={{ ...physicianChoices[item.id], ...(code && { code: code.code, system: code.system }) }}
                        onDecide={(decision, correction) => { void decide(review, item.id, decision, decision === 'keep' ? physicianChoices[item.id] : correction); }} />}
                </>;
            };

            const title = patientDisplayName(chart ?? {}) || (review.appliedItemIds.length ? 'Visita già decisa in parte' : fiscalCode || (unnamed ? 'Paziente senza codice fiscale' : 'Identità da confermare'));
            return <section key={visit.cassette.id} className={surface.tray} data-record-tray="in-arrivo" aria-label={'Visita ' + visit.cassette.id}>
                <h2 className={surface.zoneTitle}>{title}</h2>
                <div className={css.visitMeta}>
                    <span className={status.pill}>{status.label}</span>
                    {fiscalCode && fiscalCode !== title ? <span className="lume-code">{fiscalCode}</span> : null}
                    {restored && !chart && !unnamed && <span>{['Nel deposito:', patientDisplayName(deposited), deposited.fiscalCode].filter(Boolean).join(' ')}</span>}
                    {visitDay && <span>Visita del {agentReviewDay(visitDay)}</span>}
                    <span>Depositata {formatDepositTime(visit.cassette.depositedAt)}</span>
                    {review.agentDisconnected && <span>Agente scollegato</span>}
                    {contents ? <span>{contents}</span> : null}
                    {review.patient ? (
                        <Link {...tooltipProps('Apre la scheda del paziente collegato')} href={`/patients/${review.patient.id}/modules`} className={surface.islandAction}>Apri scheda</Link>
                    ) : null}
                </div>
                {batchError && <p id={batchErrorId} role="alert" className={css.alert}>{batchError}</p>}
                {alerts(visitBlockersId, review.blockers)}
                {recipient && <ChartChoice id={`visita-${id}-scelta`} recipient={recipient} patients={patients} identity={identities[identityKey]} canCreate={Boolean(newPatient)} disabled={busy} documentLabel={pdfLabel}
                    onIdentity={value => keepNewPatientIdentity(identityKey, value)} onChoose={choice => { void chooseAgentRecipient(identityKey, choice, patients); }} />}
                {review.patient && <FromChart patientId={review.patient.id} visitId={visit.cassette.id} open={chartVisit === visit.cassette.id}
                    onOpenChange={open => setOpenVisit(open ? visit.cassette.id : null)} />}
                {review.newPatient && identity && <NewPatient key={review.newPatient.ambulatoryId} id={`visita-${visit.cassette.id}-scheda`} review={review.newPatient} patients={recipient?.own === '' ? [] : patients} identity={identity} blocked={review.blockers.length > 0} disabled={busy}
                    documentLabel={pdfLabel} onChange={value => keepNewPatientIdentity(identityKey, value)} />}

                {pdfItems.length > 0 && (
                    <section className={surface.island} aria-label="PDF della visita">
                        <div className={surface.islandHeader}>
                            <span className={surface.islandIcon} aria-hidden="true"><FileText size={15} /></span>
                            <h3>PDF</h3>
                            <span className={css.pdfCount}>{pdfItems.length}</span>
                        </div>
                        {pdfItems.map(item => <div key={item.id} className={css.pdfDecision}>
                            {typeof item.value.name === 'string' ? <button {...tooltipProps('Mostra il PDF allegato alla visita')} type="button" className="mf-button-secondary" disabled={openingPdf}
                                onClick={() => { void showPdf(visit.cassette.id, visit.cassette.revision, item.id); }}>
                                {pdfLabel(item.value.name)}
                            </button> : <span>{headline(item)}</span>}
                            {pending.includes(item) ? gestures(item) : null}
                        </div>)}
                    </section>
                )}

                {review.patient && !review.blockers.length && visit.items.some(item => ['note', 'transcription'].includes(item.kind)) &&
                    <VisitCoverage key={review.patient.id + visit.cassette.revision} patient={review.patient} sources={agentVisitSources(review)} refresh={() => { void refreshAgentIncoming(); }} />}
                {notes.map(item => {
                    const noteText = agentFields(item.value).text ?? '', soap = parseSoapSections(noteText);
                    return <article key={item.id} className={surface.island}>
                        <div className={surface.islandHeader}>
                            <span className={surface.islandIcon} aria-hidden="true"><NotebookPen size={15} /></span>
                            <h3>{agentReviewItemLabels[item.kind]}</h3>
                        </div>
                        {soap ? <dl className={css.soap}>
                            {soap.map((body, index) => <div key={index}><dt>{SOAP_LABELS[body[0]!]}</dt><dd>{body}</dd></div>)}
                        </dl> : <p className={css.prose}>{noteText}</p>}
                        {itemMessages(item)}
                        {gestures(item)}
                    </article>;
                })}

                {proposals.length > 0 && (
                    <>
                        <p className={css.groupLabel}>Proposte da confermare <span>{proposals.length}</span></p>
                        <div className={css.proposals}>
                            {proposals.map(item => {
                                const source = itemSource(item);
                                const sourcePdfId = source ? pdfByName.get(source.fileName) : undefined;
                                const sourceLabel = source ? pdfLabel(source.fileName) : null;
                                const origin = desktopProposalOrigin(review, item);
                                const committed = active?.itemId === item.id && active.phase === 'committed';
                                const currentInRecord = committed ? undefined : review.currentSummary.get(item.id);
                                const therapy = visitTherapy(review, item, physicianChoices, decisions);
                                const blocked = review.itemBlockers.has(item.id);
                                const decision = committed ? active : decisions[item.id];
                                const edit = correcting?.key === statusKey(item.id) ? correcting : null;
                                const shownValues = itemValues(item);
                                const candidates = review.candidates?.get(item.id);
                                const choice = codeChoices[statusKey(item.id)];
                                const correction = decision?.correction;
                                if (correction) {
                                    if (correction.unitCode !== undefined && correction.unitCode !== shownValues.unitCode) shownValues.unit = correction.unitCode;
                                    Object.assign(shownValues, correction);
                                }
                                const proposed = review.attestations?.get(item.id);
                                const chosen = labels[statusKey(item.id)];
                                const asksStatus = !decision && review.itemNeeds.has(item.id);
                                const state = decision ? null
                                    : therapy?.equivalent || review.inRecordItemIds.includes(item.id) ? { label: 'Già in scheda', pill: surface.pillNeutral }
                                    : [blocked, therapy?.reason, therapy?.target].some(Boolean) ? { label: 'Da verificare', pill: surface.pillWarning }
                                    : asksStatus && !chosenStatus[statusKey(item.id)] ? { label: 'Manca lo stato', pill: surface.pillWarning } : null;
                                return <article key={item.id} className={`${surface.islandProposal} ${css.proposal}`}>
                                    <div className={`${surface.islandHeader} ${css.proposalHeader}`}>
                                        <span className={surface.islandIcon} aria-hidden="true"><CircleDashed size={15} /></span>
                                        <h3>{agentReviewItemLabels[item.kind]}</h3>
                                        {state ? <span className={state.pill}>{state.label}</span> : null}
                                    </div>
                                    <div className={css.proposalBody}>
                                        <div className={css.proposalFacts}>
                                            <p className={css.headline}>{proposalHeadline(item, pdfLabels, shownValues)}</p>
                                            {item.kind === 'therapy' && therapyLabel(shownValues) && <small>{therapyLabel(shownValues)}</small>}
                                            {proposed && !decision && <fieldset className={css.statusChoice}>
                                                <legend>Provenienza</legend>
                                                {Object.entries(statusLabels).map(([key, label]) => <label key={key}>
                                                    <input type="radio" name={'fonte-' + item.id} value={key}
                                                        checked={(chosen ?? (proposed.status === 'to_verify' ? '' : proposed.status)) === key}
                                                        disabled={busy || key === 'documented' && proposed.status !== key}
                                                        onChange={() => setLabels(current => ({ ...current, [statusKey(item.id)]: key }))} />
                                                    {key === 'reported' ? attestationLabel({ status: key, by: proposed.status === 'to_verify' ? 'clinician' : proposed.by }) : label}
                                                </label>)}
                                            </fieldset>}
                                            {currentInRecord !== undefined && <p className={css.current}>In scheda: {currentInRecord}</p>}
                                            {edit ? (
                                                <CorrectionForm item={item} values={edit.values} busy={busy} onChange={values => setCorrecting({ ...edit, values })} onCancel={() => setCorrecting(null)}
                                                    onSave={values => { void decide(review, item.id, 'correct', { ...values, attestation: chosen ?? '' }); }} />
                                            ) : (
                                                <dl className={css.fields}>
                                                    {agentReviewShownFields(item.kind, shownValues).map(([field, value]) => (
                                                        <div key={field}>
                                                            <dt>{fieldLabels[field] ?? field}</dt>
                                                            <dd className={field === 'dosage' && value === AGENT_DOSAGE_NOT_STATED ? css.notStated : undefined}>
                                                                {agentReviewDisplayValue(field, value)}
                                                            </dd>
                                                        </div>
                                                    ))}
                                                </dl>
                                            )}
                                        </div>
                                        <aside className={css.proposalSource} aria-label="Fonte">
                                            {sourcePdfId ? <button {...tooltipProps('Mostra il documento da cui viene la proposta')} type="button" aria-label={`Apri ${sourceLabel}`}
                                                className={css.sourceLink} disabled={openingPdf} onClick={() => { void showPdf(visit.cassette.id, visit.cassette.revision, sourcePdfId); }}>
                                                {sourceLabel}
                                            </button> : source && <span className={css.sourceName}>{sourceLabel}</span>}
                                            {origin?.basis === 'model' && <div><span className={surface.pillWarning}>Ipotesi del modello</span></div>}
                                            {origin?.basis === 'chart' && <>
                                                <span className={css.sourceName}>Dai fatti in scheda</span>
                                                <ul className={css.quote}>{origin.evidence.map(line => <li key={line}>{line}</li>)}</ul>
                                            </>}
                                            {typeof item.value.quote === 'string' && <blockquote className={css.quote}>{item.value.quote}</blockquote>}
                                        </aside>
                                    </div>
                                    {!decision && !edit && candidates && blocked && <>
                                        <DiagnosisCodeChoice id={item.id} locked={busy} options={candidates}
                                            selected={choice?.selection ?? choice?.code} documentCode={shownValues.code} documentSystem={shownValues.system}
                                            chooseCode={(code, system, selection) => setCodeChoices(current => ({ ...current, [statusKey(item.id)]: { code, system, selection } }))} />
                                        {!review.attributable?.has(item.id) && <Button {...tooltipProps('Conferma la diagnosi con la scelta indicata')} variant="secondary" disabled={busy || !choice || !agentItemCanWrite(review)}
                                            onClick={() => { if (choice) void decide(review, item.id, 'correct', { attestation: chosen ?? '', code: choice.code, system: choice.system }); }}>Conferma diagnosi</Button>}
                                    </>}
                                    {!decision && itemMessages(item)}
                                    {asksStatus && !edit ? <>
                                        <p className={css.itemBlocker}>{review.statusMessages?.get(item.id) ?? AGENT_THERAPY_STATUS_NEEDED}</p>
                                        {agentItemAwaitsDecision(review, item.id) ? <StatusChoice item={item} chosen={chosenStatus[statusKey(item.id)]} busy={busy}
                                            onChoose={status => setChosenStatus(current => ({ ...current, [statusKey(item.id)]: status }))} /> : null}
                                    </> : null}
                                    {!decision && therapy?.reason && <p className={css.itemBlocker}>{therapy.reason}</p>}
                                    {gestures(item, therapy)}
                                </article>;
                            })}
                        </div>
                    </>
                )}

                {transcriptions.map(item => {
                    const transcriptText = typeof item.value.text === 'string' ? item.value.text : '';
                    const lineCount = transcriptText.split('\n').filter(line => line.trim().length > 0).length;
                    return <details key={item.id} open={notes.length === 0} className={`${surface.island} ${css.transcript}`}>
                        <summary>
                            {agentReviewItemLabels[item.kind]} ({lineCount} {lineCount === 1 ? 'riga' : 'righe'})
                        </summary>
                        <p className={css.prose}>{transcriptText}</p>
                        {itemMessages(item)}
                        {gestures(item)}
                    </details>;
                })}

                {decided.length > 0 && (
                    <section className={`${surface.island} ${css.decided}`} aria-label="Voci decise">
                        <p className={css.groupLabel}>Decise <span>{decided.length}</span>
                            {left ? <span className={css.decisionLeft}>{left === 1 ? 'ne resta 1' : `ne restano ${left}`}</span> : null}</p>
                        <ul>
                            {decided.map(item => {
                                const isLatest = latest?.visitId === visit.cassette.id && latest.itemId === item.id;
                                const decision = review.correctedItemIds.includes(item.id) ? 'correct' : review.discardedItemIds.includes(item.id) ? 'discard' : 'keep';
                                const attributed = confirmed.has(visit.cassette.id + ':' + item.id) || decision === 'correct' && !agentItemCorrectable(item.kind);
                                const mark = attributed ? 'Confermata in scheda' : committedLabels[decision];
                                return <li key={item.id} aria-current={isLatest || undefined}>
                                    <span>{agentReviewItemLabels[item.kind]}{(attributed || decision !== 'correct') && ' · ' + headline(item)}</span>
                                    <span className={decision === 'discard' ? surface.pillNeutral : surface.pillSuccess}>{isLatest ? <InkState state="dry">{mark}</InkState> : mark}</span>
                                </li>;
                            })}
                        </ul>
                    </section>
                )}

                <footer className={css.visitFooterBlock}>
                    {alerts(actionMessagesId, actionMessages)}
                    <div className={css.visitFooter}>
                        <Button {...tooltipProps('Toglie la visita dalla coda; le voci già applicate restano in cartella')} variant="text" disabled={busy || restored}
                            onClick={() => { void discardVisit(visit.cassette, review.appliedItemIds.length > 0); }}>Scarta la visita</Button>
                        {unnamed && patient && <ChartDetails id={chartId} patient={patient} patients={patients} />}
                        {unnamed && creating && !identityBlock && <NewChartDetails id={chartId} identity={creating} />}
                        {visit.cassette.status === 'closed' && <button {...tooltipProps(retry ? 'Manda di nuovo la visita. Se è già registrata non la ripete' : 'Registra le voci confermate e lascia aperte quelle da verificare')} type="button" className={isApplicable ? 'mf-button-primary' : 'mf-button-secondary'} disabled={busy || !isApplicable}
                            aria-describedby={actionDescriptions || undefined}
                            onClick={() => { void applyVisit(review, identity, physicianChoices); }}>
                            {applying === visit.cassette.id ? 'Applicazione in corso…' : retry ? 'Riprova' : deferredItemIds.length ? creating ? 'Crea scheda e applica le voci chiare' : 'Applica le voci chiare' : creating ? 'Crea scheda e applica la visita' : decided.length ? 'Applica le voci rimaste' : 'Applica la visita'}
                        </button>}
                    </div>
                </footer>
            </section>;
        })}
        {pdf && <div className={css.pdfPreview}><DocumentViewer file={'data:application/pdf;base64,' + pdf.base64} fileName={pdf.name} onClose={() => setPdf(null)} /></div>}
    </>;
}
