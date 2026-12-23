'use client';

import { useMemo } from 'react';

import { ReportWaitChangedError } from '../attachment-collection-client';
import { db } from '../db';
import { notifyDbChange, useLiveQuery } from '../live-query';
import { isLockedDataPlaceholder } from '../locked-field-guard';
import type { ReportWait } from '../report-wait';
import { useServiceRegister } from './use-patient-registers';

const AWAITED = new Set(['prescribed', 'booked', 'performed']);

export function useReportWaits(patientId: string): { open: ReportWait[]; closed: ReportWait[] } {
    const { data: prescriptions, items } = useServiceRegister(patientId);
    const observations = useLiveQuery(() => db.observations.query({ patientId }).toArray({ rejectAuthUnavailable: true }),
        [patientId], undefined, ['observations']);
    return useMemo(() => {
        const recipes = new Map(prescriptions?.map(row => [row.id, row]));
        const resulted = new Set(observations?.map(row => row.servicePrescriptionItemId));
        const rows = (observations && items || []).flatMap(item => {
            const recipe = recipes.get(item.prescriptionId);
            return recipe ? [{ open: AWAITED.has(item.status) && !resulted.has(item.id), wait: {
                id: item.id, version: item.version, name: item.serviceName, requestedAt: recipe.prescribedAt.toLocaleDateString('sv-SE'),
                reference: recipe.requestReference, loinc: item.codeSystem === 'LOINC' ? item.serviceCode : undefined, document: item.reportDocumentId,
            } }] : [];
        });
        const readable = !rows.some(({ wait }) => isLockedDataPlaceholder(wait.name) || isLockedDataPlaceholder(wait.reference));
        return { open: readable ? rows.filter(row => row.open).map(row => row.wait) : [], closed: rows.map(row => row.wait).filter(wait => wait.document) };
    }, [prescriptions, items, observations]);
}

export function notifyReportWaits() {
    notifyDbChange('service_prescriptions');
    notifyDbChange('service_prescription_items');
}

export async function settleReportWaits(patientId: string, attachmentId: string, reportAction: 'receive' | 'reopen', waits: readonly { id: string; version: number }[]) {
    try {
        for (const { id, version } of waits) {
            const response = await fetch(`/api/service-prescription-items/${encodeURIComponent(id)}`, {
                method: 'PUT', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ version, patientId, reportAction, attachmentId }),
            });
            if (response.status === 409) throw new ReportWaitChangedError();
            if (!response.ok) throw new Error('report_unconfirmed');
        }
    } finally { notifyReportWaits(); }
}
