import { isTherapyTransitionAllowed } from '../../clinical-status-transitions';
import { therapyInformant } from './clinical-context-lexicon';
import { normalizeDosage, sameDay, sameDrug } from './dossier-clinical-equality';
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

type Medicine = { drugName?: string | null | undefined; activePrinciple?: string | null | undefined; dosage?: string | null | undefined; status?: string | null | undefined };
export type TherapyRow = Medicine & { id: string; drugName: string; startDate?: unknown; version?: number | undefined };

const phrase = (list: string) => new RegExp(String.raw`(?:(?<![\p{L}\d./+-])(?:${list})|/(?:die|d[iì]|giorno|sett(?:imana)?|mese))(?![\p{L}\d])`, 'gu');
const frequency = phrase(String.raw`x ?\d+(?:/die|volte)?|(?:\d+|una |due |tre )(?:/die|volt[ae])|\d+min(?:uti)?|(?:ogni|per) \d+(?:h|ore|gg|giorni|settimane|mesi)|(?:ore|alle|h) ?[\d.:]+(?:(?: ?e (?:alle )?|-)[\d.:]+)*|bid|die|d[iì]|giorn[oi]|sett(?:imana)?|mese|(?:lun|mart|mercol|giov)ed[iì]|venerd[iì]|sabato|domenica|mattin[ao]|mezzogiorno|pomeriggio|sera|notte|colazione|pranzo|cena|past[oi]|stomaco|vuoto|pieno|digiuno|dormire|coricarsi|bisogno|alterni|per (?:os|via orale)|os|sc|im|ev|prima|dopo|ogni|al?|ai|alla|alle|la|il|i|dei|di|del|e`);
const oneUnit = phrase(String.raw`(?:(?:1|una?) ?)?(?:cp[rs]?|compress[ae]|capsul[ae]|bustin[ae]|fial[ae]|fl|pastigli[ae]|cerott[oi])\.?(?: da)?`);
const without = (dosage: string, words: RegExp) => dosage.replace(words, ' ').replace(/[\s,;()]+/gu, ' ').trim();
const writtenDosage = (dosage?: string | null) => dosage === AGENT_DOSAGE_NOT_STATED ? '' : normalizeDosage(dosage);
const packStrength = (name?: string | null) => normalizeDosage(name).match(/(?<![^\s(])\d[\d./]*(?:mg|mcg|g|ml|ui|u|unità)(?:\/[^\s,;()]+)?(?! ?\+|[\p{L}\d])/u)?.[0];
const bareName = (name?: string | null) => name?.replace(/\s+\d[\d.,/+\s]*(?:(?:mg|mcg|g|ml|ui|u|[µμ]g)\b.*|%.*)?$/iu, '');
const nameDose = (name?: string | null) => (normalizeDosage(name).match(/\b\d[\d.]*(?![\d.]|c[aeop]|bust|fial|flac)[^\s,;()/+]*/gu) ?? []).join(' ');

export function doseIncluded(stored: Medicine, dosage?: string | null) {
    const part = writtenDosage(dosage), full = writtenDosage(stored.dosage), dose = without(full, frequency);
    return !part || [full, dose, without(dose, oneUnit) || packStrength(stored.drugName)].includes(part);
}

const sameMedicine = (first: Medicine, second: Medicine) => sameDrug(first, second)
    || sameDrug({ ...first, drugName: bareName(first.drugName) }, { ...second, drugName: bareName(second.drugName) });
function samePack(stored: Medicine, proposed: Medicine) {
    const pack = nameDose(proposed.drugName), own = nameDose(stored.drugName);
    return !pack || (own ? (own + ' ').startsWith(pack + ' ') : doseIncluded(stored, pack));
}
const covers = (stored: Medicine, proposed: Medicine) => samePack(stored, proposed) && doseIncluded(stored, proposed.dosage);

export const completeness = (drug: Medicine, visit: Medicine[]) => visit.filter(other => sameMedicine(other, drug) && covers(drug, other)).length + Number(Boolean(writtenDosage(drug.dosage)));

export function compareTherapies<T extends TherapyRow>(rows: T[], drug: Record<string, string | null | undefined>, sameVisit: Medicine[] = []) {
    const same = rows.filter(row => sameMedicine(row, drug)), others = sameVisit.filter(other => sameMedicine(other, drug));
    const status = parseTherapyStatus(drug.status), dosage = drug.dosage ?? '';
    const having = (wanted: string) => same.filter(row => parseTherapyStatus(row.status) === wanted);
    const matches = ['active', 'suspended', 'unverified'].map(having).find(found => found.length) ?? [];
    const [row] = matches.filter(found => parseTherapyStatus(found.status) !== 'unverified');
    const equivalent = (!row || status === 'unverified' || parseTherapyStatus(row.status) === status)
        && having(status ?? '').some(found => covers(found, drug) && (status !== 'completed' || sameDay(found.startDate, drug.startDate)));
    const conflict = others.some(other => !covers(other, drug) && !covers(drug, other)) ? 'Due dosi diverse per lo stesso farmaco.'
        : status === 'unverified' && !equivalent && [...same, ...others].some(other => parseTherapyStatus(other.status) === 'active')
            ? 'Questa terapia è già in corso. Scegli «In corso» o scarta la proposta.' : undefined;
    if (conflict) return { matches, equivalent: false, changes: {}, reason: conflict };
    const newDose = row && status !== 'suspended' && !doseIncluded(row, dosage) ? dosage : '';
    const otherPack = row && (!samePack(row, drug) || newDose && !normalizeDosage(newDose).startsWith(packStrength(row.drugName) ?? (nameDose(row.drugName) ? '' : nameDose(drug.drugName))));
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
