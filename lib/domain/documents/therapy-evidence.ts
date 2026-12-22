import { sameDrug } from './dossier-clinical-equality';
import { parseTherapyStatus } from '../../status-normalization';

export function therapyEvidence(passage: string, suspended: boolean) {
    const reportSource = /\b(?:caregiver|figli[oa]|moglie|marito|madre|padre|badante)\b/iu.test(passage) ? 'caregiver'
        : /\b(?:medico|curante|confermo)\b/iu.test(passage) ? 'clinician'
        : /\b(?:paziente|riferisce|riferito dal paziente|assumo)\b/iu.test(passage) ? 'patient' : 'document';
    const conditional = /\b(?:se|qualora|eventualmente|consigli\w*|in caso|pronto soccorso|somministrat\w*|da sospendere)\b/iu.test(passage)
        || /\bal bisogno\b/iu.test(passage) && !/\brisulta in uso\b/iu.test(passage);
    const taking = /\b(?:assume|assumo|riferisce di assumere|riferisce assunzione|assunzione in corso|risulta in uso|sta assumendo|prosegue|in terapia|terapia domiciliare)\b/iu.test(passage);
    const status = conditional ? '' : suspended ? 'suspended' : taking ? 'active' : '';
    return { status, reportSource, conditional };
}

type Row = { id: string; drugName: string; activePrinciple?: string | null; deletedAt?: unknown; status?: string | null; version?: number };
export function suspensionTarget(rows: Row[], drug: Pick<Row, 'drugName' | 'activePrinciple'>) {
    const matches = rows.filter(row => !row.deletedAt && parseTherapyStatus(row.status) === 'active' && sameDrug(row, drug));
    return matches.length === 1 && matches[0]!.version ? { therapyId: matches[0]!.id, expectedVersion: matches[0]!.version } : null;
}
