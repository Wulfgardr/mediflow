'use client';

import { statusLabels, attestationLabel, therapyLabel } from '@/lib/clinical-attestation';
import { DiagnosisCodeChoice } from '@/components/diagnosis-code-choice';
import { VisitCoverage } from '@/components/visit-coverage';
import { patientDisplayName } from '@/lib/patient-identity';
import { useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { CircleDashed, FileText, Inbox, NotebookPen } from 'lucide-react';
import { refreshAgentIncoming, applyReviewedAgentVisitAndCreatePatient, applyReviewedAgentVisits, canDiscardIncomingAgentVisit, decideAgentVisitItem, discardIncomingAgentVisit, readIncomingAgentPdf, stageNewAgentVisitItem, type agentIncomingSnapshot } from '@/lib/agent-incoming';
import { visitTherapy, agentVisitSources, AGENT_CORRECTABLE_FIELDS, AGENT_THERAPY_STATUSES, AGENT_THERAPY_STATUS_NEEDED, MODEL_HYPOTHESIS_NEEDS_DECISION, agentCorrectionDropsDrugCodes, desktopProposalOrigin, agentItemAwaitsDecision, agentItemCanWrite, agentItemListUnreadable, agentItemDiscardAdmitted, agentItemCorrectable, clearVisitItems, agentVisitAwaitsReview, newAgentPatientBlock, agentVisitItemsBlock, type AgentPatientIdentity, type AgentPhysicianChoices, type AgentVisitReview, type DraftAgentItemDecision } from '@/lib/agent-visit-review';
import type { AgentCassetteIndexEntry, AgentItemDecision } from '@/lib/agent-visit-application-contract';
import { AGENT_DOSAGE_NOT_STATED, agentReviewDay, agentReviewDisplayValue, agentReviewDocumentLabel, agentReviewFieldLabels as fieldLabels, agentReviewFieldValues as fieldValues,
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

function parseSoapSections(text: string): Array<{ key: string; label: string; body: string }> | null {
    const sections: Array<{ key: string; label: string; body: string[] }> = [];
    for (const rawLine of text.split('\n')) {
        const match = /^\s*([SOAP])\s*:\s*(.*)$/u.exec(rawLine);
        if (match) {
            const key = match[1]!;
            sections.push({ key, label: SOAP_LABELS[key] ?? key, body: [rawLine.trim()] });
        } else if (sections.length > 0) {
            sections[sections.length - 1]!.body.push(rawLine);
        } else if (rawLine.trim()) {
            return null;
        }
    }
    if (sections.length < 2) return null;
    return sections.map(section => ({ key: section.key, label: section.label, body: section.body.join('\n').trim() }));
}

function itemValues(item: VisitItem): Record<string, string> {
    const raw = item.value.values;
    return raw && typeof raw === 'object' ? Object.fromEntries(Object.entries(raw).map(([field, value]) => [field, String(value ?? '')])) : {};
}

function proposalHeadline(item: VisitItem, pdfLabels: ReadonlyMap<string, string> = new Map(), values = itemValues(item)): string {
    if (item.kind === 'therapy' && values.drugName) return values.dosage && values.dosage !== AGENT_DOSAGE_NOT_STATED ? `${values.drugName} · ${values.dosage}` : values.drugName;
    if (item.kind === 'allergy' && values.substance) return values.substance;
    if (item.kind === 'service' && values.serviceName) return values.serviceName;
    if (item.kind === 'diagnosis' && values.description) return values.code ? `${values.code} · ${values.description}` : values.description;
    if (item.kind === 'exemption' && values.code) return `Esenzione ${values.code}`;
    if (item.kind === 'observation' && values.display) return [values.display, [values.value, values.unitCode].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
    if (item.kind === 'checkup' && values.title) return values.date ? `${values.title} · ${agentReviewDay(values.date)}` : values.title;
    if (item.kind === 'pdf' && typeof item.value.name === 'string') return pdfLabels.get(item.value.name) ?? agentReviewDocumentLabel(item.value.name, null);
    return agentReviewItemLabels[item.kind];
}

function formatDepositTime(timestamp: number): string {
    return new Date(timestamp).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' });
}

function itemSource(item: VisitItem): { fileName: string; date: string | undefined } | null {
    const source = item.value.source;
    if (!source || typeof source !== 'object' || !('fileName' in source)) return null;
    const values = itemValues(item);
    const date = 'documentDate' in source && typeof source.documentDate === 'string' && source.documentDate ? source.documentDate
        : values.reportedOn || values.prescribedAt || values.observedAt || values.date;
    return { fileName: String(source.fileName), date };
}

function documentLabels(items: VisitItem[]): Map<string, string> {
    const dates = new Map<string, string | undefined>();
    for (const item of items) {
        if (item.kind === 'pdf' && typeof item.value.name === 'string' && !dates.has(item.value.name)) dates.set(item.value.name, undefined);
    }
    for (const item of items) {
        const source = itemSource(item);
        if (source && !dates.get(source.fileName)) dates.set(source.fileName, source.date);
    }
    const labels = new Map<string, string>();
    const used = new Map<string, number>();
    for (const [fileName, date] of dates) {
        const label = agentReviewDocumentLabel(fileName, date);
        const count = (used.get(label) ?? 0) + 1;
        used.set(label, count);
        labels.set(fileName, count === 1 ? label : `${label} (${count})`);
    }
    return labels;
}

function CorrectionForm({ item, values, busy, onChange, onCancel, onSave }: {
    item: VisitItem; values: Record<string, string>; busy: boolean; onChange: (values: Record<string, string>) => void;
    onCancel: () => void; onSave: (values: Record<string, string>) => void;
}) {
    const fields = agentItemCorrectable(item.kind) ? AGENT_CORRECTABLE_FIELDS[item.kind] : [];
    const read = (form: HTMLFormElement) => {
        const data = new FormData(form);
        return Object.fromEntries(fields.map(field => [field, String(data.get(field) ?? '')]));
    };
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        onSave(read(event.currentTarget));
    };
    return <form className={css.correction} onSubmit={submit} onChange={event => onChange(read(event.currentTarget))}
        aria-label={'Correggi ' + agentReviewItemLabels[item.kind].toLowerCase()}>
        {fields.map(field => <label key={field} className={css.correctionField}>
            <span>{fieldLabels[field] ?? field}</span>
            {field === 'status' && item.kind === 'therapy'
                ? <select name={field} defaultValue={values[field] ?? ''} disabled={busy} className="mf-input" required>
                    {values[field] ? null : <option value="" disabled>Scegli</option>}
                    {AGENT_THERAPY_STATUSES.map(status => <option key={status} value={status}>{fieldValues.status?.[status] ?? status}</option>)}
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
            {fieldValues.status?.[status] ?? status}
        </label>)}
    </fieldset>;
}

const draftLabels = { keep: 'Da tenere', correct: 'Correzione da salvare', discard: 'Da scartare' };

function ItemGestures({ review, item, label, busy, missing, chosen, therapy, draft, onDecide, onCorrect, onUndo }: {
    review: AgentVisitReview; item: VisitItem; label: string; busy: boolean; missing: boolean; chosen?: string; therapy: ReturnType<typeof visitTherapy>; draft?: DraftAgentItemDecision;
    onDecide: (decision: AgentItemDecision) => void; onCorrect: () => void; onUndo: () => void;
}) {
    if (!agentItemAwaitsDecision(review, item.id)) return null;
    if (draft) return <div className={css.itemActions}>
        <span className={surface.pillNeutral}>{draftLabels[draft.decision]}</span>
        <Button {...tooltipProps('Riporta la proposta allo stato da decidere')} variant="text" disabled={busy} onClick={onUndo}>Annulla scelta</Button>
    </div>;
    const canWrite = agentItemCanWrite(review) && !review.excluded?.has(item.id);
    const unreadable = agentItemListUnreadable(review, item);
    const canDiscard = canDiscardIncomingAgentVisit(review.visit.cassette) && agentItemDiscardAdmitted(review);
    const source = review.attestations?.get(item.id);
    const needsPdf = !review.newPatient && source?.status === 'documented' && (!chosen || chosen === source.status) && !review.appliedItemIds.includes(source.evidence?.attachmentId ?? '');
    const cannotKeep = needsPdf || therapy?.reason || Boolean(review.itemBlockers.get(item.id)?.length) || (item.kind !== 'therapy' && review.inRecordItemIds.includes(item.id)) || missing;
    const reasonId = `correggi-${review.visit.cassette.id}-${item.id}`;
    return <div className={css.itemActions} role="group" aria-label={'Decidi ' + label} data-decision-group>
        {needsPdf && <span className={css.correctionNote}>Per tenere la voce con riscontro, applica la visita o tieni prima il PDF.</span>}
        {unreadable ? <span id={reasonId} className={css.correctionNote}>{UNREADABLE_LIST[item.kind === 'allergy' ? 'allergies' : item.kind === 'diagnosis' ? 'diagnoses' : 'exemptions']}</span> : null}
        <Button {...tooltipProps('Esclude questa proposta: non sarà scritta in cartella')} variant="text" disabled={busy || !canDiscard} onClick={() => onDecide('discard')}>Scarta</Button>
        {agentItemCorrectable(item.kind) ? <Button {...tooltipProps('Apre la proposta per correggerla prima di tenerla')} variant="text" disabled={busy || !canWrite || unreadable} aria-describedby={unreadable ? reasonId : undefined}
            onClick={onCorrect}>Correggi</Button> : null}
        <Button {...tooltipProps(therapy?.target ? 'Conferma le modifiche alla terapia esistente' : 'Conferma questa voce')} variant="secondary" disabled={busy || !canWrite || Boolean(cannotKeep)} onClick={() => onDecide('keep')}>{therapy?.target ? 'Aggiorna la terapia in scheda' : 'Tieni'}</Button>
    </div>;
}

function focusNextDecision(section: Element | null | undefined) {
    if (document.activeElement && document.activeElement !== document.body && document.activeElement.isConnected) return;
    const next = section?.querySelector<HTMLElement>('[data-decision-group] button:not(:disabled)') ?? document.querySelector<HTMLElement>('[data-decision-group] button:not(:disabled)');
    next?.focus();
}

function NewPatientFields({ identity, onChange, disabled }: {
    identity: AgentPatientIdentity; onChange(identity: AgentPatientIdentity): void; disabled: boolean;
}) {
    return <fieldset className={`${surface.island} ${css.newPatient}`} disabled={disabled}>
        <legend>Nuova scheda</legend>
        {([['taxCode', 'Codice fiscale', 16], ['firstName', 'Nome', 120], ['lastName', 'Cognome', 120]] as const).map(([field, label, maxLength]) => <label key={field}>{label}
            <input className="mf-input" value={identity[field]} maxLength={maxLength} onChange={event => onChange({ ...identity, [field]: event.target.value })} />
        </label>)}
    </fieldset>;
}

export const useVisitLabels = () => useState<Record<string, string>>({});

export function VisitQueue({ visits, unreadableVisits, busy: storeBusy, refreshing, applicationErrors, drafts, labelState }: Snapshot & { labelState?: ReturnType<typeof useVisitLabels> }) {
    const confirm = useConfirm();
    const { showToast } = useToast();
    const [applying, setApplying] = useState<string | null>(null);
    const [pdf, setPdf] = useState<{ base64: string; name: string } | null>(null);
    const [openingPdf, setOpeningPdf] = useState(false);
    const [pdfError, setPdfError] = useState<string | null>(null);
    const [codeChoices, setCodeChoices] = useState<Record<string, { code: string; system: string; selection?: string | undefined }>>({});
    const [correcting, setCorrecting] = useState<{ key: string; values: Record<string, string> } | null>(null);
    const [feedback, setFeedback] = useState<DecisionFeedback | null>(null);
    const liveStatus = useRef<HTMLSpanElement>(null);
    const [notice, setNotice] = useState<{ role: 'status' | 'alert'; text: string } | null>(null);
    const focusNotice = useRef(false);
    useExpiry(feedback?.phase === 'committed' ? feedback : null, setFeedback, clinicalInkMs, acknowledgeClinicalWrite);
    const busy = decisionBusy(storeBusy, feedback);
    const [latest, setLatest] = useState<{ visitId: string; itemId: string } | null>(null);
    const localLabels = useVisitLabels();
    const [labels, setLabels] = labelState ?? localLabels;
    const [chosenStatus, setChosenStatus] = useState<Record<string, string>>({});
    const showPdf = async (visitId: string, revision: number, itemId: string) => {
        setOpeningPdf(true);
        setPdfError(null);
        try { setPdf(await readIncomingAgentPdf(visitId, revision, itemId)); }
        catch (error) {
            if (!(error instanceof DOMException && error.name === 'AbortError')) setPdfError(error instanceof Error ? error.message : 'PDF non disponibile.');
        } finally { setOpeningPdf(false); }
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
            const complete = receipt.visitState === 'applied' || receipt.visitState === 'decided';
            setFeedback({ ...saving, correction, phase: 'committed', complete });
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
        setNotice(applied ? { role: 'status', text: clearVisitItems(review, drafts[visitId]?.decisions, choices).deferredItemIds.length ? 'Voci registrate. La visita resta aperta.' : 'Visita applicata e tolta dalla coda.' } : { role: 'alert', text: 'La visita non è stata applicata.' });
    };
    const discardVisit = async (cassette: AgentCassetteIndexEntry, partlyApplied = false) => {
        const { confirmed } = await confirm({
            title: 'Scartare la visita?',
            message: partlyApplied
                ? 'La visita uscirà dalla coda. Le voci già in scheda restano salvate.'
                : 'La visita uscirà dalla coda e le sue voci saranno scartate.',
            confirmLabel: 'Scarta la visita',
            tone: 'danger',
        });
        if (confirmed) await discardIncomingAgentVisit(cassette);
    };
    const [identities, setIdentities] = useState<Record<string, AgentPatientIdentity>>({});
    const listedIds = new Set([...visits.map(({ visit }) => visit.cassette.id), ...unreadableVisits.map(visit => visit.id)]);
    const displayed = [...visits];
    if (feedback?.complete && feedback.current() && !listedIds.has(feedback.review.visit.cassette.id)) {
        displayed.splice(feedback.index, 0, feedback.review);
    }

    return <>
        <span hidden ref={liveStatus} />
        {notice && <p ref={node => { if (focusNotice.current) node?.focus(); focusNotice.current = false; }} tabIndex={-1} role={notice.role} className={css.notice}>
            <InkState state="dry">{notice.text}</InkState>
        </p>}
        {Array.from(applicationErrors, ([id, { message }]) => listedIds.has(id) ? null :
            <p key={id} role="alert" className={css.alert}>{message}</p>)}
        {pdfError && <p role="alert" className={css.alert}>{pdfError}</p>}
        {!displayed.length && !unreadableVisits.length && !busy && !refreshing && (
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
            const { visit } = review;
            const target = feedback?.review.visit.cassette;
            const active = target?.id === visit.cassette.id && target.revision === visit.cassette.revision ? feedback : null;
            const decidedIds = new Set([...review.appliedItemIds, ...review.discardedItemIds]);
            if (active) decidedIds.delete(active.itemId);
            const pending = visit.items.filter(item => !decidedIds.has(item.id));
            const left = pending.filter(item => item.id !== active?.itemId).length;
            const decided = visit.items.filter(item => decidedIds.has(item.id));
            const pdfItems = visit.items.filter(item => item.kind === 'pdf');
            const pdfByName = new Map(pdfItems.filter(item => typeof item.value.name === 'string').map(item => [String(item.value.name), item.id]));
            const pdfLabels = documentLabels(visit.items);
            const pdfLabel = (name: string) => pdfLabels.get(name) ?? agentReviewDocumentLabel(name, null);
            const headline = (item: VisitItem) => proposalHeadline(item, pdfLabels);
            const notes = pending.filter(item => item.kind === 'note');
            const transcriptions = pending.filter(item => item.kind === 'transcription');
            const proposals = pending.filter(item => item.kind !== 'pdf' && item.kind !== 'note' && item.kind !== 'transcription');
            const applicationError = applicationErrors.get(visit.cassette.id);
            const batchError = applicationError?.fromBatch ? applicationError.message : null;
            const itemError = applicationError?.itemId ? applicationError : null;
            const visitError = applicationError && !itemError && !batchError ? applicationError.message : null;
            const draft = drafts[visit.cassette.id];
            const decisions = draft?.revision === visit.cassette.revision ? draft.decisions : {};
            const identityKey = visit.cassette.id + ':' + visit.cassette.revision;
            const identity = review.newPatient && (identities[identityKey] ?? review.newPatient.proposed);
            const identityBlock = review.newPatient && identity ? newAgentPatientBlock(review.newPatient, identity) : undefined;
            const statusKey = (itemId: string) => identityKey + ':' + itemId;
            const physicianChoices = Object.fromEntries(visit.items.map(({ id: itemId }) => [
                itemId, { status: chosenStatus[statusKey(itemId)] ?? '', attestation: labels[statusKey(itemId)] ?? '' },
            ]));
            const { selected, deferredItemIds, block } = clearVisitItems(review, decisions, physicianChoices);
            const itemBlock = agentVisitItemsBlock(selected, decisions, physicianChoices)
                ?? (block === MODEL_HYPOTHESIS_NEEDS_DECISION || !selected.visit.items.length ? block : undefined);
            const actionMessages = [identityBlock, review.blockers.length ? null : itemBlock, visitError].filter((message): message is string => Boolean(message));
            const visitBlockersId = `visita-${visit.cassette.id}-dubbi`;
            const actionMessagesId = `visita-${visit.cassette.id}-esito`;
            const batchErrorId = `visita-${visit.cassette.id}-rifiutata`;
            const actionDescriptions = [batchError ? batchErrorId : null, review.blockers.length > 0 ? visitBlockersId : null,
                actionMessages.length > 0 ? actionMessagesId : null].filter(Boolean).join(' ');
            const isApplicable = agentVisitAwaitsReview(selected, identity ?? undefined, decisions, physicianChoices);
            const fiscalCode = typeof visit.anchor.fiscalCode === 'string' ? visit.anchor.fiscalCode : null;
            const hasPatientName = Boolean(review.patient && (review.patient.firstName || review.patient.lastName));
            const status = visit.cassette.status !== 'closed'
                ? { label: 'Deposito in corso', pill: surface.pillNeutral }
                : isApplicable && !deferredItemIds.length
                ? { label: decided.length ? 'Decisa in parte' : identity ? 'Da confermare' : 'Pronta da applicare', pill: surface.pillSuccess }
                : { label: 'Da verificare', pill: surface.pillWarning };
            const contents = [
                notes.length > 0 ? 'Nota' : null,
                transcriptions.length > 0 ? 'Trascrizione' : null,
                pdfItems.length > 0 ? `${pdfItems.length} PDF` : null,
                proposals.length > 0 ? (proposals.length === 1 ? '1 proposta' : `${proposals.length} proposte`) : null,
            ].filter(Boolean).join(' · ');
            const itemMessages = (item: VisitItem) => (review.itemBlockers.get(item.id) ?? [])
                .map(message => <p key={message} className={css.itemBlocker}>{message}</p>);
            const gestures = (item: VisitItem, therapy?: ReturnType<typeof visitTherapy>) => {
                const asksStatus = review.itemNeeds.get(item.id)?.includes('status') === true;
                const status = chosenStatus[statusKey(item.id)];
                return <>
                    {itemError?.itemId === item.id ? <p role="alert" className={css.itemAlert}>{itemError.message}</p> : null}
                    {active?.itemId === item.id ? <DecisionStatus feedback={active} /> : correcting?.key === statusKey(item.id) ? null : <ItemGestures chosen={labels[statusKey(item.id)]} therapy={therapy} review={review} item={item} label={headline(item)} busy={busy} missing={asksStatus && !status || review.attestations?.get(item.id)?.status === 'to_verify' && !labels[statusKey(item.id)]} draft={decisions[item.id]}
                        onCorrect={() => setCorrecting({ key: statusKey(item.id), values: itemValues(item) })}
                        onUndo={() => stageNewAgentVisitItem(visit.cassette.id, visit.cassette.revision, item.id, null)}
                        onDecide={decision => { void decide(review, item.id, decision, decision === 'keep' ? physicianChoices[item.id] : undefined); }} />}
                </>;
            };

            const title = hasPatientName && review.patient ? patientDisplayName(review.patient) : fiscalCode ?? 'Identità da confermare';
            return <section key={visit.cassette.id} className={surface.tray} data-record-tray="in-arrivo" aria-label={'Visita ' + visit.cassette.id}>
                <h2 className={surface.zoneTitle}>{title}</h2>
                <div className={css.visitMeta}>
                    <span className={status.pill}>{status.label}</span>
                    {hasPatientName && fiscalCode ? <span className="lume-code">{fiscalCode}</span> : null}
                    <span>Depositata {formatDepositTime(visit.cassette.depositedAt)}</span>
                    {review.agentDisconnected && <span>Agente scollegato</span>}
                    {contents ? <span>{contents}</span> : null}
                    {review.patient ? (
                        <Link {...tooltipProps('Apre la scheda del paziente collegato')} href={`/patients/${review.patient.id}/modules`} className={surface.islandAction}>Apri scheda</Link>
                    ) : null}
                </div>
                {batchError && <p id={batchErrorId} role="alert" className={css.alert}>{batchError}</p>}
                {review.blockers.length > 0 && (
                    <div id={visitBlockersId} className={`${surface.island} ${css.blockers}`}>
                        {review.blockers.map((message, index) => <p role="alert" key={index}>{message}</p>)}
                    </div>
                )}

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

                {review.patient && !review.blockers.length && visit.items.some(item => item.kind === 'note' || item.kind === 'transcription') &&
                    <VisitCoverage key={review.patient.id + visit.cassette.revision} patient={review.patient} sources={agentVisitSources(review)} refresh={() => { void refreshAgentIncoming(); }} />}
                {notes.map(item => {
                    const noteText = typeof item.value.text === 'string' ? item.value.text : '';
                    const soap = parseSoapSections(noteText);
                    return <article key={item.id} className={surface.island}>
                        <div className={surface.islandHeader}>
                            <span className={surface.islandIcon} aria-hidden="true"><NotebookPen size={15} /></span>
                            <h3>{agentReviewItemLabels[item.kind]}</h3>
                        </div>
                        {soap ? <dl className={css.soap}>
                            {soap.map(section => <div key={section.key}><dt>{section.label}</dt><dd>{section.body}</dd></div>)}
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
                                const therapy = visitTherapy(review, item, chosenStatus[statusKey(item.id)], decisions);
                                const itemBlockers = review.itemBlockers.get(item.id) ?? [];
                                const decision = committed ? active : decisions[item.id];
                                const edit = correcting?.key === statusKey(item.id) ? correcting : null;
                                const shownValues = itemValues(item);
                                const candidates = review.candidates?.get(item.id);
                                const choice = codeChoices[statusKey(item.id)];
                                const correction = decision?.correction;
                                if (correction) {
                                    if (correction.unitCode !== undefined && correction.unitCode !== shownValues.unitCode) shownValues.unit = correction.unitCode;
                                    Object.assign(shownValues, correction);
                                    if (agentCorrectionDropsDrugCodes(item, correction)) {
                                        delete shownValues.aic;
                                        delete shownValues.atc;
                                    }
                                }
                                const proposed = review.attestations?.get(item.id);
                                const chosen = labels[statusKey(item.id)];
                                const asksStatus = !decision && review.itemNeeds.get(item.id)?.includes('status') === true;
                                const state = decision ? null
                                    : therapy?.equivalent || review.inRecordItemIds.includes(item.id) ? { label: 'Già in scheda', pill: surface.pillNeutral }
                                    : itemBlockers.length || therapy?.reason || therapy?.target ? { label: 'Da verificare', pill: surface.pillWarning }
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
                                            {source ? (
                                                sourcePdfId ? (
                                                    <button {...tooltipProps('Mostra il documento da cui viene la proposta')} type="button" aria-label={`Apri ${sourceLabel}`} className={css.sourceLink} disabled={openingPdf}
                                                        onClick={() => { void showPdf(visit.cassette.id, visit.cassette.revision, sourcePdfId); }}>
                                                        {sourceLabel}
                                                    </button>
                                                ) : <span className={css.sourceName}>{sourceLabel}</span>
                                            ) : null}
                                            {origin?.basis === 'model' && <div><span className={surface.pillWarning}>Ipotesi del modello</span></div>}
                                            {origin?.basis === 'chart' && <>
                                                <span className={css.sourceName}>Dai fatti in scheda</span>
                                                <ul className={css.quote}>{origin.evidence.map(line => <li key={line}>{line}</li>)}</ul>
                                            </>}
                                            {typeof item.value.quote === 'string' && <blockquote className={css.quote}>{item.value.quote}</blockquote>}
                                        </aside>
                                    </div>
                                    {!decision && !edit && candidates && itemBlockers.length > 0 && <>
                                        <DiagnosisCodeChoice id={item.id} locked={busy} options={candidates}
                                            selected={choice?.selection ?? choice?.code} documentCode={shownValues.code} documentSystem={shownValues.system}
                                            chooseCode={(code, system, selection) => setCodeChoices(current => ({ ...current, [statusKey(item.id)]: { code, system, selection } }))} />
                                        <Button {...tooltipProps('Conferma la diagnosi con la scelta indicata')} variant="secondary" disabled={busy || !choice || !agentItemCanWrite(review)}
                                            onClick={() => { if (choice) void decide(review, item.id, 'correct', { attestation: chosen ?? '', code: choice.code, system: choice.system }); }}>Conferma diagnosi</Button>
                                    </>}
                                    {!decision && itemBlockers.map(message => <p key={message} className={css.itemBlocker}>{message}</p>)}
                                    {review.itemNeeds.get(item.id)?.includes('status') && !edit && !decision ? <>
                                        <p className={css.itemBlocker}>{AGENT_THERAPY_STATUS_NEEDED}</p>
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
                                const mark = (text: string) => isLatest ? <InkState state="dry">{text}</InkState> : text;
                                return <li key={item.id} aria-current={isLatest || undefined}>
                                    {review.correctedItemIds.includes(item.id)
                                        ? <><span>{agentReviewItemLabels[item.kind]}</span><span className={surface.pillSuccess}>{mark('Corretta in scheda')}</span></>
                                        : <><span>{agentReviewItemLabels[item.kind]} · {headline(item)}</span>
                                            {review.discardedItemIds.includes(item.id)
                                                ? <span className={surface.pillNeutral}>{mark('Scartata')}</span>
                                                : <span className={surface.pillSuccess}>{mark('In scheda')}</span>}</>}
                                </li>;
                            })}
                        </ul>
                    </section>
                )}

                <footer className={css.visitFooterBlock}>
                    {identity && <NewPatientFields identity={identity} disabled={busy}
                        onChange={value => setIdentities(current => ({ ...current, [identityKey]: value }))} />}
                    {actionMessages.length > 0 && (
                        <div id={actionMessagesId} className={`${surface.island} ${css.blockers}`}>
                            {actionMessages.map((message, index) => <p role="alert" key={index}>{message}</p>)}
                        </div>
                    )}
                    <div className={css.visitFooter}>
                        <Button {...tooltipProps('Toglie la visita dalla coda; le voci già applicate restano in cartella')} variant="text" disabled={busy || !canDiscardIncomingAgentVisit(visit.cassette)}
                            onClick={() => { void discardVisit(visit.cassette, review.appliedItemIds.length > 0); }}>Scarta la visita</Button>
                        {visit.cassette.status === 'closed' && <button {...tooltipProps('Registra le voci confermate e lascia aperte quelle da verificare')} type="button" className={isApplicable ? 'mf-button-primary' : 'mf-button-secondary'} disabled={busy || !isApplicable}
                            aria-describedby={actionDescriptions || undefined}
                            onClick={() => { void applyVisit(review, identity, physicianChoices); }}>
                            {applying === visit.cassette.id ? 'Applicazione in corso…' : deferredItemIds.length ? identity ? 'Crea scheda e applica le voci chiare' : 'Applica le voci chiare' : identity ? 'Crea scheda e applica la visita' : decided.length ? 'Applica le voci rimaste' : 'Applica la visita'}
                        </button>}
                    </div>
                </footer>
            </section>;
        })}
        {pdf && <div className={css.pdfPreview}><DocumentViewer file={'data:application/pdf;base64,' + pdf.base64} fileName={pdf.name} onClose={() => setPdf(null)} /></div>}
    </>;
}
