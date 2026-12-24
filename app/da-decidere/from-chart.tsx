'use client';

import { Disclosure } from '@/components/disclosure';
import { PatientFiveLines } from '@/components/patient-five-lines';
import surface from '@/components/record-surface.module.css';
import { Button } from '@/components/ui/button';
import { db, type ClinicalEntry } from '@/lib/db';
import { useLiveQueryState } from '@/lib/live-query';
import { readPatientSection } from '@/lib/patient-opening';
import { projectPatientSummary } from '@/lib/patient-summary';
import { summaryInFiveLines } from '@/lib/patient-summary-lines';
import { projectVisitReference } from '@/lib/patient-therapy-changes';
import { tooltipProps } from '@/lib/ui/tooltip';

const tables = ['patients', 'entries', 'therapies', 'observations', 'checkups', 'attachments', 'service_prescriptions', 'service_prescription_items', 'prosthetic_prescriptions'];
const unread = () => null;

function depositedBy(visitId: string, { metadata }: ClinicalEntry) {
    const origin = metadata?.provenance;
    return Boolean(origin && typeof origin === 'object' && 'visitId' in origin && origin.visitId === visitId);
}

export async function readSummary(patientId: string, visitId: string) {
    const options = { rejectAuthUnavailable: true };
    const [patient, entries, therapies, observations, checkups, attachments, servicePrescriptions, servicePrescriptionItems, prostheticPrescriptions] = await Promise.all([
        readPatientSection(patientId, 'patient'),
        readPatientSection(patientId, 'diary').catch(unread), readPatientSection(patientId, 'therapies').catch(unread),
        readPatientSection(patientId, 'observations').catch(unread), readPatientSection(patientId, 'checkups').catch(unread),
        readPatientSection(patientId, 'attachments').catch(unread),
        db.servicePrescriptions.query({ patientId }).toArray(options).catch(unread), db.servicePrescriptionItems.query({ patientId }).toArray(options).catch(unread),
        db.prostheticPrescriptions.query({ patientId }).toArray(options).catch(unread),
    ]);
    if (!patient) throw new Error('Scheda non disponibile.');
    const readAt = new Date();
    const before = (entries ?? []).filter(entry => !depositedBy(visitId, entry));
    return projectPatientSummary({
        patient, reference: projectVisitReference(patientId, before, readAt), readAt, entries, therapies, observations, checkups, attachments,
        servicePrescriptions, servicePrescriptionItems, prostheticPrescriptions,
    });
}

function ChartLines({ patientId, visitId }: { patientId: string; visitId: string }) {
    const { data, error, loading, refresh } = useLiveQueryState(() => readSummary(patientId, visitId), [patientId, visitId], undefined, tables);
    const partial = data && summaryInFiveLines(data).some(line => line.unread.length);
    return <>
        {error || partial ? <p role="alert">{loading ? 'Lettura della scheda…' : error ? 'Scheda non letta.' : 'Scheda letta solo in parte.'} <Button {...tooltipProps('Rilegge la scheda')} variant="text" onClick={refresh}>Riprova</Button></p> : null}
        {error ? null : <PatientFiveLines summary={data} open={{ sheet: `/patients/${encodeURIComponent(patientId)}/modules` }} />}
    </>;
}

export function FromChart({ patientId, visitId, open, onOpenChange }: { patientId: string; visitId: string; open: boolean; onOpenChange: (open: boolean) => void }) {
    return <div className={surface.island}><Disclosure title="Dalla scheda" headingLevel={3} open={open} onOpenChange={onOpenChange}>
        {open ? <ChartLines key={patientId} patientId={patientId} visitId={visitId} /> : null}
    </Disclosure></div>;
}
