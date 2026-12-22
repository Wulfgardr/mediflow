import { isTherapyTransitionAllowed } from '../../clinical-status-transitions';
import { therapyInformant } from './clinical-context-lexicon';
import { normalizeDosage, sameDrug } from './dossier-clinical-equality';
import { AGENT_DOSAGE_NOT_STATED } from '../../agent-visit-review-labels';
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

export type TherapyRow = { id: string; drugName: string; dosage?: string | null; activePrinciple?: string | null | undefined; deletedAt?: unknown; status?: string | null; version?: number | undefined };

const strength = String.raw`\d+(?:\.\d+)?(?:mg|mcg|g|ml|ui|u|µg)\b`;
const packStrength = (name?: string) => normalizeDosage(name).match(new RegExp(String.raw`\b` + strength, 'u'))?.[0];
const bareName = (name = '') => name.replace(/\s+\d+(?:[.,]\d+)?\s*(?:mg|mcg|g|ml|ui|u|µg)\b.*$/iu, '');

export function doseIncluded(stored: { drugName?: string; dosage?: string | null | undefined }, dosage: string) {
    if (!dosage || dosage === AGENT_DOSAGE_NOT_STATED) return true;
    const full = normalizeDosage(stored.dosage), part = normalizeDosage(dosage);
    return full === part || new RegExp('^' + strength, 'u').test(part)
        && (part === packStrength(stored.drugName) || full.startsWith(part + ' ') || full === part + '/die');
}

export function compareTherapies<T extends TherapyRow>(rows: T[], drug: Record<string, string | null | undefined>) {
    const same = rows.filter(row => !row.deletedAt && (sameDrug(row, drug)
        || sameDrug({ ...row, drugName: bareName(row.drugName) }, { ...drug, drugName: bareName(drug.drugName ?? '') })));
    const byStatus = (status: string) => same.filter(row => parseTherapyStatus(row.status) === status);
    const active = byStatus('active'), matches = active.length ? active : byStatus('suspended');
    const status = parseTherapyStatus(drug.status), dosage = drug.dosage ?? '';
    const equivalent = matches.some(row => parseTherapyStatus(row.status) === status && doseIncluded(row, dosage));
    const [row] = matches;
    const newDose = row && status !== 'suspended' && !doseIncluded(row, dosage) ? dosage : '';
    const pack = packStrength(row?.drugName), otherPack = Boolean(pack && newDose && !normalizeDosage(newDose).startsWith(pack));
    const target = !equivalent && matches.length === 1 && row?.version && status && !otherPack && isTherapyTransitionAllowed(row.status ?? '', status)
        ? { therapyId: row.id, expectedVersion: row.version } : undefined;
    const changes = { ...(status && status !== row?.status && { status }), ...(newDose && { dosage: newDose }) };
    const reason = !equivalent && status && !target && (row || drug.documentedSuspension)
        ? matches.length > 1 ? 'Ci sono più terapie compatibili. Verifica quale modificare nella scheda.'
        : otherPack ? 'La dose riferita non corrisponde al nome del farmaco in scheda. Modifica la terapia nella scheda.'
        : 'Non trovo una sola terapia in corso da modificare.'
        : !equivalent && !row && (status === 'suspended' || status === 'completed') && !drug.startDate
            ? 'Per una terapia sospesa o conclusa serve la data di inizio. Premi Correggi e compila «Dal», oppure scegli «Da verificare».' : undefined;
    return { matches, equivalent, target, changes, reason };
}
