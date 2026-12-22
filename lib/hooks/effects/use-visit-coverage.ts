import { useEffect, useMemo } from 'react';
import { loadClinicalEntryDiagnoses, useClinicalEntryCatalog } from '../../entry-surface/catalog-index-store';
import { visitCoverage, type VisitSource } from '../../domain/documents/visit-coverage';
import { readEncryptedList } from '../../encrypted-list';
import { db, type Patient } from '../../db';
import { useTherapyRegister } from '../use-patient-registers';
import { useLiveQueryState } from '../../live-query';

export function useVisitCoverage(patient: Patient, sources: VisitSource[]) {
    const { id } = patient;
    const state = useClinicalEntryCatalog();
    useEffect(() => { loadClinicalEntryDiagnoses(); }, []);
    const register = useTherapyRegister(id);
    const checks = useLiveQueryState(() => db.checkups.query({ patientId: id }).toArray({ signal: db.getSessionReadSignal(), rejectAuthUnavailable: true }), [id], undefined, ['checkups']);
    const mentions = useMemo(() => {
        if (state.status !== 'ready' || state.diagnoses !== 'ready' || db.getSessionReadSignal().aborted) return;
        if (register.loading || checks.loading) return;
        return visitCoverage(sources, {
            diagnoses: readEncryptedList(patient.diagnoses), allergies: readEncryptedList(patient.allergies), exemptions: readEncryptedList(patient.exemptions),
            therapies: register.error ? null : register.data?.records.filter(row => row.patientId === id && !row.deletedAt) ?? null,
            checkups: checks.error ? null : checks.data?.filter(row => row.patientId === id && !row.deletedAt && row.status === 'pending') ?? null,
        }, state.catalog.index);
    }, [state, patient, sources, id, checks.loading, checks.data, checks.error, register.loading, register.data, register.error]);
    return { mentions, register, checks, failed: state.status === 'error' || (state.status === 'ready' && state.diagnoses === 'error') };
}
