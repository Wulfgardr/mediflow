import type { ClinicalEntry, ServicePrescription } from './db';
import { isLockedDataPlaceholder } from './locked-field-guard';
import type { DossierAcquisitionCandidate } from './domain/documents/dossier-acquisition';

const dayOf = (entry: ClinicalEntry) => entry.date.toISOString().slice(0, 10);
const normalized = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('it-IT');

export function compareDossierCandidate(candidate: DossierAcquisitionCandidate, entries: readonly ClinicalEntry[],
    prescriptions: readonly ServicePrescription[]): ClinicalEntry | 'conflicting_record' | 'comparison_unreadable' | undefined {
    const peers = entries.filter(entry => entry.type === 'note' || (candidate.role === 'cda_document' && entry.type === 'exam'));
    if (peers.some(entry => isLockedDataPlaceholder(entry.title) || isLockedDataPlaceholder(entry.content)
        || isLockedDataPlaceholder(entry.metadata))) return 'comparison_unreadable';
    const named = peers.filter(entry => normalized(entry.title) === normalized(candidate.title) && dayOf(entry) === candidate.date);
    const equal = named.filter(entry => entry.content === candidate.text);
    const prescription = candidate.prescription;
    if (prescription) {
        if (candidate.role === 'requested_service') {
            if (prescriptions.some(item => isLockedDataPlaceholder(item.requestReference) || isLockedDataPlaceholder(item.serviceName))) {
                return 'comparison_unreadable';
            }
            if (prescriptions.some(item => item.requestReference?.trim() === prescription.nre
                || (item.prescribedAt.toISOString().slice(0, 10) === candidate.date
                    && (item.serviceCode === prescription.code || normalized(item.serviceName) === normalized(prescription.description))))) {
                return 'conflicting_record';
            }
        }
        const related = peers.filter(entry => {
            const previous = entry.metadata?.documentaryPrescription;
            return previous && typeof previous === 'object' && 'nre' in previous && 'code' in previous
                && previous.nre === prescription.nre && previous.code === prescription.code;
        });
        if (related.some(entry => !equal.includes(entry))) return 'conflicting_record';
    }
    if (named.length === 1 && equal.length === 1) return equal[0];
    if (named.length) return 'conflicting_record';
    return undefined;
}
