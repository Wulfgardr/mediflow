'use client';

import { useMemo } from 'react';

import { db } from '../db';
import { readDossierAcquisitionSource, type DossierCurrentness, type DossierSourcePorts } from '../document-dossier-session';
import { notifyDbChange, useLiveQuery } from '../live-query';
import { reportWaitLabel, reportWaitsOf, type ReportWait, type ReportWaits } from '../report-wait';
import { useServiceRegister } from './use-patient-registers';

export function useReportWaits(patientId: string): ReportWaits {
    const { data: prescriptions, items } = useServiceRegister(patientId);
    const observations = useLiveQuery(() => db.observations.query({ patientId }).toArray({ rejectAuthUnavailable: true }),
        [patientId], undefined, ['observations']);
    return useMemo(() => prescriptions && items && observations ? reportWaitsOf(prescriptions, items, observations) : { open: [], settled: [] },
        [prescriptions, items, observations]);
}

export function notifyReportWaits() {
    notifyDbChange('service_prescriptions');
    notifyDbChange('service_prescription_items');
}

type ReportSource = { attachment: { id: string; currentness?: DossierCurrentness | undefined }; record: { source: { sha256: string } } };

const named = (waits: readonly ReportWait[]) => waits.map(wait => reportWaitLabel(wait, waits)).join('; ');
export const unconfirmedReportWaits = (waits: readonly ReportWait[], action = 'Chiusura') =>
    waits.length ? `${action} non confermata: ${named(waits)}. Controlla in Prestazioni prima di riprovare.` : '';

async function unsettledReportWaits(patientId: string, attachmentId: string, receive: boolean, waits: readonly ReportWait[]): Promise<string> {
    const items: unknown = await fetch(`/api/service-prescription-items?patientId=${encodeURIComponent(patientId)}`, { cache: 'no-store' })
        .then(response => response.ok ? response.json() : null).catch(() => null);
    if (!Array.isArray(items)) return unconfirmedReportWaits(waits, receive ? 'Chiusura' : 'Riapertura');
    const left = waits.filter(({ id }) => items.some(item => item.id === id && item.reportDocumentId === attachmentId) !== receive);
    if (!left.length) return '';
    return receive ? `Il referto non ha chiuso: ${named(left)}. Controlla l’attesa e il documento, poi riprova.` : `Attesa non riaperta: ${named(left)}. Se serve, riaprila in Prestazioni.`;
}

export async function settleReportWaits(ports: DossierSourcePorts, patientId: string, { attachment, record }: ReportSource, reportAction: 'receive' | 'reopen', waits: readonly ReportWait[], signal: AbortSignal) {
    const target = { patientId, attachmentId: attachment.id }, receive = reportAction === 'receive';
    const original = receive && await readDossierAcquisitionSource(ports, { ...target, sourceSha256: record.source.sha256, signal }).catch(() => null);
    if (original) original.fill(0);
    if (original || !receive) for (const { id, version } of waits) {
        const response = await fetch(`/api/service-prescription-items/${encodeURIComponent(id)}`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...target, version, reportAction, expected: receive ? attachment.currentness : undefined }),
        }).catch(() => null);
        if (!response?.ok) break;
    }
    notifyReportWaits();
    return unsettledReportWaits(patientId, attachment.id, receive, waits);
}

export async function settleAcquiredWaits(ports: DossierSourcePorts, patientId: string, documents: readonly ReportSource[], sources: readonly { key: string; sha256: string }[],
    outcomes: readonly { key: string; status: string; attachmentId?: string | undefined }[], closes: Readonly<Record<string, readonly ReportWait[]>>, signal: AbortSignal) {
    const notices: string[] = [];
    for (const [sha256, waits] of Object.entries(closes)) {
        if (!waits.length) continue;
        const outcome = outcomes.find(item => item.attachmentId && sources.some(source => source.key === item.key && source.sha256 === sha256));
        const id = outcome?.attachmentId ?? '';
        const document = outcome?.status === 'reused' && documents.find(({ attachment }) => attachment.id === id);
        notices.push(document ? await settleReportWaits(ports, patientId, document, 'receive', waits, signal) : await unsettledReportWaits(patientId, id, true, waits));
    }
    return notices.filter(Boolean).join(' ');
}
