import { therapyInformant } from './clinical-context-lexicon';
import { sameDrug, sameDosage } from './dossier-clinical-equality';
import { parseTherapyStatus } from '../../status-normalization';

export function therapyEvidence(passage: string, suspended: boolean, note = false) {
    const reportSource = therapyInformant.test(passage) ? 'caregiver'
        : /\b(?:medico|curante|confermo)\b/iu.test(passage) ? 'clinician'
        : /\b(?:riferisce|riferito dal paziente|assumo|prendo)\b/iu.test(passage) ? 'patient' : note ? 'clinician' : 'document';
    const conditional = /\b(?:se|qualora|eventualmente|consigli\w*|in caso|in ps|pronto soccorso|somministrat\w*|da sospendere|dovrebbe|domani|forse|potrebbe)\b/iu.test(passage);
    const taking = /\b(?:assum[eo]|prend[eo]|sta prendendo|in cura con|continua|in trattamento con|usa|ha iniziato|riferisce di assumere|riferisce assunzione|assunzione in corso|risulta in uso|sta assumendo|prosegue|in terapia|terapia domiciliare)\b/iu.test(passage);
    const status = conditional ? '' : suspended ? 'suspended' : taking ? 'active' : '';
    return { status, reportSource, conditional };
}

export function compareTherapies<T extends Row>(rows: T[], drug: Record<string, string | null | undefined>) {
    const matches = rows.filter(row => !row.deletedAt && sameDrug(row, drug));
    const equivalent = matches.length > 0 && matches.every(row =>
        parseTherapyStatus(row.status) === drug.status && sameDosage(row.dosage, drug.dosage));
    return { matches, equivalent };
}

type Row = { id: string; drugName: string; dosage?: string | null; activePrinciple?: string | null; deletedAt?: unknown; status?: string | null; version?: number };
export function suspensionTarget(rows: Row[], drug: Pick<Row, 'drugName' | 'activePrinciple'>) {
    const matches = rows.filter(row => !row.deletedAt && parseTherapyStatus(row.status) === 'active' && sameDrug(row, drug));
    return matches.length === 1 && matches[0]!.version ? { therapyId: matches[0]!.id, expectedVersion: matches[0]!.version } : null;
}
