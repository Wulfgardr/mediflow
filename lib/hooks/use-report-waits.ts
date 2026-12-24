'use client';

import { useMemo } from 'react';

import { ReportWaitChangedError } from '../attachment-collection-client';
import { db } from '../db';
import { readDossierAcquisitionSource, type DossierDocumentView, type DossierPorts } from '../document-dossier-session';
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

export async function settleReportWaits(ports: DossierPorts, patientId: string, { attachment, record }: DossierDocumentView, reportAction: 'receive' | 'reopen', waits: readonly ReportWait[], signal: AbortSignal) {
    const target = { patientId, attachmentId: attachment.id }, receive = reportAction === 'receive';
    try {
        const original = receive ? await readDossierAcquisitionSource(ports, { ...target, sourceSha256: record.source.sha256, signal }) : null;
        if (receive && !original) throw new Error('report_unconfirmed');
        original?.fill(0);
        for (const [index, { id, version }] of waits.entries()) {
            const response = await fetch(`/api/service-prescription-items/${encodeURIComponent(id)}`, {
                method: 'PUT', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...target, version, reportAction, expected: receive ? attachment.currentness : undefined }),
            });
            if (response.status === 409) throw new ReportWaitChangedError(reportAction === 'reopen'
                ? 'L’attesa è cambiata dopo la chiusura. Se serve, riaprila in Prestazioni.'
                : `Il referto non ha chiuso: ${waits.slice(index).map(wait => reportWaitLabel(wait, waits)).join('; ')}. L’attesa è cambiata: controlla e riprova.`);
            if (!response.ok) throw new Error('report_unconfirmed');
        }
    } finally { notifyReportWaits(); }
}
