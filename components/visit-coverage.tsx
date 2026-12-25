'use client';

import { useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { clinicalRichTextToPlainText, isClinicalRichTextHtml } from '@/lib/clinical-rich-text';
import type { ClinicalEntry, Patient } from '@/lib/db';
import type { VisitMention, VisitSource } from '@/lib/domain/documents/visit-coverage';
import { useVisitCoverage } from '@/lib/hooks/effects/use-visit-coverage';
import { tooltipProps } from '@/lib/ui/tooltip';
import PatientEditForm from './patient-edit-form';
import PrivacyBlur from './privacy-blur';
import TherapyManager from './therapy-manager';

const destinations = { allergy: 'Allergie', therapy: 'Terapie', diagnosis: 'Diagnosi', checkup: 'Prossimi passaggi',
    observation: 'Misure', service: 'Prestazioni', context: 'Anamnesi', exemption: 'Esenzioni' };
const actions: Partial<Record<VisitMention['kind'], string>> = { allergy: 'Verifica allergia', therapy: 'Verifica farmaco', diagnosis: 'Verifica diagnosi', checkup: 'Pianifica controllo' };
const reasons = { missing: 'Voce non trovata', different: 'Diversa dalla scheda', uncertain: 'Da chiarire', unreadable: 'Elenco non leggibile' };
const day = (date?: string) => date ? new Date(date).toLocaleDateString('it-IT') : 'Data non indicata';

export function DiaryCoverage({ patient, entries, slot }: { patient: Patient; entries: ClinicalEntry[]; slot: HTMLElement | null }) {
    const sources = useMemo(() => entries.filter(e => e.patientId === patient.id && !e.deletedAt && e.type === 'visit').map(e => {
        const origin = e.metadata?.provenance;
        const visitId = origin && typeof origin === 'object' && 'visitId' in origin && typeof origin.visitId === 'string' ? origin.visitId : e.id;
        return { visitId, sourceId: e.id, text: e.content, title: e.title, date: new Date(e.date).toISOString() };
    }), [entries, patient.id]);
    return sources.length ? <VisitCoverage key={patient.id} patient={patient} sources={sources} slot={slot} /> : null;
}

export function VisitCoverage({ patient, sources, refresh, slot }: { patient: Patient; sources: VisitSource[]; refresh?: () => void; slot?: HTMLElement | null }) {
    const summary = useRef<HTMLElement>(null);
    const [selected, select] = useState<VisitMention>();
    const close = () => select(undefined);
    const plain = useMemo(() => sources.map(s => isClinicalRichTextHtml(s.text) ? { ...s, text: clinicalRichTextToPlainText(s.text) } : s), [sources]);
    const { mentions, register, checks, failed } = useVisitCoverage(patient, plain);
    if (failed) return <p role="status">Cataloghi non disponibili. Verifica le visite nel diario.</p>;
    if (!mentions?.length || patient.isArchived) return null;
    const title = `Dalle visite · ${mentions.length} da verificare`;
    const open = () => {
        summary.current?.closest('details')?.setAttribute('open', '');
        summary.current?.focus();
    };
    return <details className="type-body">
        <summary ref={summary}>{title}</summary>
        {slot && createPortal(<button {...tooltipProps('Mostra le voci citate nelle visite e assenti dalla scheda')} type="button" className="mf-button-text" onClick={open}>{title}</button>, slot)}
        <p className="type-meta">Testi esaminati dal {day(sources.at(-1)?.date)} al {day(sources[0]?.date)}. Alcune voci possono sfuggire.</p>
        {mentions.map((m, i) => <article className="my-3" key={i}>
            <strong>{destinations[m.kind]} · {reasons[m.reason]}</strong>
            {m.references.map(r => <p key={r.sourceId + ':' + r.start}><PrivacyBlur>{r.title}</PrivacyBlur> · {day(r.date)} · «<PrivacyBlur>{r.quote}</PrivacyBlur>»</p>)}
            {m.therapyId && <a className="mf-button-text" href={refresh ? `/patients/${encodeURIComponent(patient.id)}/modules#terapie` : '#terapie'}><span>Apri terapie · <PrivacyBlur>{m.label}</PrivacyBlur></span></a>}
            {!m.therapyId && m.label && m.kind in actions && m.reason !== 'unreadable' && !m.suspended && m.reason !== 'different' && !selected &&
                <button {...tooltipProps('Apre il modulo con i dati della visita')} className="mf-button-text" type="button" onClick={() => select(m)}>{actions[m.kind]}</button>}
        </article>)}
        {selected && <section>
            <p><PrivacyBlur>{selected.quote}</PrivacyBlur></p>
            {selected.kind === 'therapy' ? <TherapyManager patient={patient} patientId={patient.id} register={register} prefill={{ ...selected, close }} /> : <>
                <button {...tooltipProps('Chiude il modulo senza salvare')} type="button" className="mf-button-text" onClick={close}>Chiudi verifica</button>
                {checks.data && !checks.error ? <PatientEditForm initialRecord={{ ...patient, checkups: checks.data }} prefill={selected} onSaved={() => { close(); refresh?.(); }} onReloaded={close} />
                    : <p role="alert">Controlli non disponibili. Riapri la scheda.</p>}
            </>}
        </section>}
    </details>;
}
