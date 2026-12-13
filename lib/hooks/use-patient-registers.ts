'use client';

import { readPatientSection } from '../patient-opening';
import { db } from '@/lib/db';
import { useLiveQuery, useLiveQueryState } from '@/lib/live-query';

export function useServiceRegister(patientId: string) {
    const prescriptions = useLiveQueryState(
        () => db.servicePrescriptions.query({ patientId }).toArray({ rejectAuthUnavailable: true }),
        [patientId], undefined, ['service_prescriptions'],
    );
    const items = useLiveQuery(
        () => db.servicePrescriptionItems.query({ patientId }).toArray({ rejectAuthUnavailable: true }),
        [patientId], undefined, ['service_prescription_items'],
    );
    return { ...prescriptions, items };
}

export function useProstheticRegister(patientId: string) {
    return useLiveQueryState(
        () => db.prostheticPrescriptions.query({ patientId }).toArray({ rejectAuthUnavailable: true }),
        [patientId], undefined, ['prosthetic_prescriptions'],
    );
}

export function useTherapyRegister(patientId: string) {
    return useLiveQueryState(
        async () => ({ records: await readPatientSection(patientId, 'therapies'), readAt: new Date() }),
        [patientId], undefined, ['therapies'],
    );
}
