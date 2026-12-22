import { headingQualifiers, negationCues } from './clinical-context-lexicon';
import {
    normalizeStepEntryDate, parseStepReference,
    type DossierStepEntriesAbstention, type DossierStepEntriesResponse, type DossierStepEntry,
    type DossierStepEntryInformant, type DossierStepEntryRelative, type DossierStepEntryStatus,
} from './dossier-step-entries-contract';
import type { DossierStep, DossierStepMap } from './dossier-step-map';

export const DOSSIER_STEP_ENTRIES_VERIFICATION_SCHEMA = 'mediflow.dossier.step-entries.verification.v1' as const;

export type DossierStepEntryDiscardCode =
    | 'map_not_current' | 'step_unresolved' | 'step_other_version' | 'concept_not_in_steps' | 'number_not_in_steps'
    | 'dose_not_in_steps' | 'date_invalid' | 'date_not_in_steps' | 'subject_not_in_steps' | 'informant_not_in_steps'
    | 'subject_conflict';

export type DossierStepEntryDoubtCode =
    | 'family_context' | 'negation_in_source' | 'negation_not_in_source' | 'suspension_not_in_source'
    | 'suspension_in_source' | 'uncertainty_in_source' | 'hypothetical_as_pending' | 'no_uncertainty_in_source'
    | 'conflicting_status' | 'undecided_by_source' | 'source_discordant' | 'start_date_differs';

export const DOSSIER_STEP_ENTRY_DOUBT_MESSAGES: Readonly<Record<DossierStepEntryDoubtCode, string>> = Object.freeze({
    family_context: 'Il passo riferisce il dato a un familiare.',
    negation_in_source: 'Il passo contiene una negazione.',
    negation_not_in_source: 'Il passo non nega il dato.',
    suspension_not_in_source: 'La fonte non dichiara la sospensione.',
    suspension_in_source: 'Il passo parla di una sospensione.',
    uncertainty_in_source: 'La fonte esprime un dubbio o una condizione.',
    hypothetical_as_pending: 'La fonte la descrive come solo ipotetica.',
    no_uncertainty_in_source: 'La fonte non esprime incertezza.',
    conflicting_status: 'Un’altra voce sullo stesso dato ha uno stato diverso.',
    undecided_by_source: 'La fonte lascia la decisione aperta.',
    source_discordant: 'La fonte riporta indicazioni discordanti.',
    start_date_differs: 'Il passo indica un’altra data di inizio.',
});

export type DossierDocumentDateDoubtCode = 'document_date_differs' | 'document_date_not_in_steps' | 'document_date_invalid';

export const DOSSIER_DOCUMENT_DATE_DOUBT_MESSAGES: Readonly<Record<DossierDocumentDateDoubtCode, string>> = Object.freeze({
    document_date_differs: 'La data del documento non coincide con quella verificata.',
    document_date_not_in_steps: 'La data del documento non compare nel testo.',
    document_date_invalid: 'La data del documento non è una data valida.',
});

export type DossierStepEntryDoubt = Readonly<{ code: DossierStepEntryDoubtCode; message: string }>;

export type DossierVerifiedStepEntry = Readonly<{
    index: number;
    entry: DossierStepEntry;
    eventDate: string;
    outcome: 'presentable' | 'presentable_with_doubts' | 'discarded';
    doubts: readonly DossierStepEntryDoubt[];
    discard: Readonly<{ code: DossierStepEntryDiscardCode; reference?: string }> | null;
    steps: readonly DossierStep[];
}>;

export type DossierStepEntriesVerification = Readonly<{
    schemaVersion: typeof DOSSIER_STEP_ENTRIES_VERIFICATION_SCHEMA;
    sourceSha256: string;
    abstention: DossierStepEntriesAbstention;
    documentDate: Readonly<{ value: string; doubt: Readonly<{ code: DossierDocumentDateDoubtCode; message: string }> | null }>;
    entries: readonly DossierVerifiedStepEntry[];
    counts: Readonly<{ presentable: number; presentableWithDoubts: number; discarded: number }>;
}>;

export type DossierStepEntriesVerificationInput = Readonly<{
    map: DossierStepMap;
    currentSourceSha256: string;
    response: DossierStepEntriesResponse;
    verifiedDocumentDate: string | null;
}>;

export const foldText = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[’`]/gu, '\'').replace(/\s+/gu, ' ').trim();

const STOPWORDS = new Set(['di', 'del', 'della', 'dello', 'dei', 'degli', 'delle', 'al', 'alla', 'allo', 'ai', 'agli', 'alle',
    'in', 'con', 'per', 'da', 'dal', 'dalla', 'e', 'a', 'il', 'la', 'lo', 'i', 'gli', 'le', 'un', 'una', 'uno', 'su', 'sul', 'sulla', 'nel', 'nella']);
const UNITS = new Set(['mcg', 'ug', 'mg', 'g', 'ml', 'ui', 'u', 'meq', 'mmol', 'gtt', 'gocce', 'cp', 'cpr', 'die', 'microgrammi', 'milligrammi', 'grammi']);

const wordTokens = (text: string) => foldText(text).match(/[a-z]+|\d+(?:[.,]\d+)?/gu) ?? [];

function contentWords(concept: string): string[] {
    return wordTokens(concept).filter((word) => /^[a-z]+$/u.test(word) && word.length >= 3 && !STOPWORDS.has(word) && !UNITS.has(word));
}

const numbersIn = (text: string) => foldText(text).match(/\d+(?:[.,]\d+)?/gu) ?? [];

function wordMatches(expected: string, actual: string): boolean {
    if (expected === actual) return true;
    return expected.length >= 5 && actual.length >= 5 && expected.slice(0, 5) === actual.slice(0, 5);
}

const hasWord = (haystack: readonly string[], word: string) => haystack.some((token) => wordMatches(word, token));

function numberPattern(value: string): string {
    return value.replace(/[.,]/u, '[.,]');
}

const MICROGRAMS = '(?:mcg|ug|[µμ]g|microgrammi|microgrammo)';
const UNIT_FORMS: Readonly<Record<string, string>> = {
    mcg: MICROGRAMS, ug: MICROGRAMS, microgrammi: MICROGRAMS,
    mg: '(?:mg|milligrammi|milligrammo)', milligrammi: '(?:mg|milligrammi|milligrammo)',
    g: '(?:g|grammi|grammo)', grammi: '(?:g|grammi|grammo)', ml: '(?:ml|millilitri)', ui: '(?:ui|u\\.i\\.|unita)', u: '(?:u|ui|unita)',
    meq: 'meq', mmol: 'mmol', gtt: '(?:gtt|gocce)', gocce: '(?:gtt|gocce)',
};

function quantityWritten(value: string, unit: string | undefined, text: string): boolean {
    const unitSource = unit ? `\\s*${UNIT_FORMS[unit] ?? unit}(?![a-z])` : '(?![\\d]|[.,]\\d)';
    return new RegExp(`(?<![\\d.,])${numberPattern(value)}${unitSource}`, 'u').test(text);
}

function doseWritten(dose: string, text: string): boolean {
    const folded = foldText(dose).replace(/[µμ]g/gu, 'mcg');
    const quantities = [...folded.matchAll(/(\d+(?:[.,]\d+)?)\s*([a-z]+)?/gu)];
    if (!quantities.length) {
        const words = contentWords(folded);
        const steps = wordTokens(text);
        return words.every((word) => hasWord(steps, word));
    }
    return quantities.every(([, value, unit]) => quantityWritten(value, unit && UNIT_FORMS[unit] ? unit : undefined, text));
}

const MONTHS = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];

function dateWritten(iso: string, text: string): boolean {
    const [year, month, day] = iso.split('-');
    const d = String(Number(day));
    const m = String(Number(month));
    const numeric = new RegExp(`(?<!\\d)0?${d}[./-]0?${m}[./-]${year}(?!\\d)`, 'u');
    const written = new RegExp(`(?<!\\d)0?${d}°?\\s+${MONTHS[Number(month) - 1]}\\s+${year}(?!\\d)`, 'u');
    return numeric.test(text) || written.test(text) || text.includes(iso);
}

const RELATIVE_FORMS: Readonly<Record<DossierStepEntryRelative, RegExp>> = {
    mother: /\b(?:madre|mamma)\b/u,
    father: /\b(?:padre|papa)\b/u,
    spouse: /\b(?:coniuge|moglie|marito|consorte|compagn[oa]|convivente)\b/u,
    son: /\bfigli[oi]\b/u,
    daughter: /\bfigli[ae]\b/u,
    brother: /\bfratell[oi]\b/u,
    sister: /\bsorell[ae]\b/u,
    other_relative: /\b(?:familiar[ei]|nonn[oaie]|zi[oaie]|nipot[ei]|cugin[oaie]|suocer[oaie]|cognat[oaie]|genitor[ei])\b/u,
    companion: /\b(?:accompagnat(?:ore|rice)|caregiver|badante|amic[oa])\b/u,
};

export const ANY_RELATIVE = new RegExp(Object.values(RELATIVE_FORMS).map((form) => form.source).join('|'), 'u');
export const PATIENT_MARKER = /\b(?:paziente|assistit[oa]|persona)\b/u;
const OWNERSHIP = String.raw`[^.;]{0,40}?\b(?:assum\w*|prend\w*|ricev\w*|soffr\w*|affett[oa]|in terapia)\b[^.;]{0,60}?`;

const PATIENT_OWNERSHIP = String.raw`[^.;]{0,30}?\b(?:ha avuto|ha presentato|presenta|assume|soffre|lamenta|(?:e )?affett[oa])\b[^.;]{0,40}?`;

const conceptSource = (anchor: string) => anchor.slice(0, 5).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function relativeOwns(sentence: string, anchor: string): boolean {
    return new RegExp(`(?:${ANY_RELATIVE.source})${OWNERSHIP}\\b${conceptSource(anchor)}`, 'u').test(sentence);
}

function patientOwns(sentence: string, anchor: string): boolean {
    return !relativeOwns(sentence, anchor)
        && new RegExp(`(?:${PATIENT_MARKER.source})${PATIENT_OWNERSHIP}\\b${conceptSource(anchor)}`, 'u').test(sentence);
}

const HYPOTHETICAL = /\b(?:ipotetic[oaie]|solo se|soltanto (?:se|con|in caso)|si prenderebbe|nessuna richiesta (?:e )?stata emessa|eventual[ei]|eventualmente|se necessari[oa]|qualora|possibilita)\b/u;
const PENDING = /\b(?:da valutare|da rivalutare|rinvia(?:ta)? la decisione|decisione (?:e )?rinviata|(?:rimane|resta) da decidere|da definire|da decidere|non riesce a stabilire)\b/u;
const DISCORDANT = /\b(?:discordan\w*|non riesce a stabilire|inconciliabil\w*|illeggibil\w*|contrastant\w*|in contraddizione)\b/u;
const START_DATE = /\b(?:dal|a partire dal|con decorrenza(?: dal)?)\s+(\d{1,2}[./-]\d{1,2}[./-]\d{4})/gu;
const DECIDED = /\b(?:ha firmato|firmat[oa] la richiesta|(?:e )?fissat[oa] per|concordat[oa]|prescritt[oa]|programmat[oa]|risulta eseguit[oa]|conferma)\b/u;

const POSITIVE: ReadonlySet<DossierStepEntryStatus> = new Set(['present', 'decided', 'performed']);
const UNCERTAIN: ReadonlySet<DossierStepEntryStatus> = new Set(['hypothetical', 'to_evaluate']);

const isRelative = (value: DossierStepEntryInformant): value is DossierStepEntryRelative =>
    Object.hasOwn(RELATIVE_FORMS, value);

function sentencesOf(text: string): string[] {
    return foldText(text).split(/(?<=[.!?;])\s+/u).filter(Boolean);
}

type Resolution = Readonly<{ steps: DossierStep[] }> | Readonly<{ code: 'step_unresolved' | 'step_other_version'; reference: string }>;

function resolveSteps(map: DossierStepMap, references: readonly string[]): Resolution {
    const steps: DossierStep[] = [];
    for (const reference of references) {
        const location = parseStepReference(reference);
        if (!location) return { code: 'step_unresolved', reference };
        if (location.sourceSha256 !== null && location.sourceSha256 !== map.sourceSha256) return { code: 'step_other_version', reference };
        const step = map.kind === 'paged'
            ? map.pages[location.page - 1]?.steps[location.ordinal - 1]
            : map.kind === 'unpaginated' && location.page === 0 ? map.steps[location.ordinal - 1] : undefined;
        if (!step || (location.sourceSha256 !== null && step.id !== reference)) return { code: 'step_unresolved', reference };
        if (!steps.includes(step)) steps.push(step);
    }
    return steps.length ? { steps } : { code: 'step_unresolved', reference: '' };
}

function conceptKey(entry: DossierStepEntry): string {
    return `${entry.kind}|${entry.subject}|${contentWords(entry.concept).map((word) => word.slice(0, 6)).join(' ')}`;
}

type Checked = Readonly<{ discard: DossierVerifiedStepEntry['discard']; doubts: DossierStepEntryDoubtCode[]; steps: DossierStep[]; eventDate: string }>;

function checkEntry(map: DossierStepMap, entry: DossierStepEntry): Checked {
    const resolution = resolveSteps(map, entry.steps);
    const empty = { doubts: [], steps: [], eventDate: '' };
    if ('code' in resolution) return { ...empty, discard: { code: resolution.code, reference: resolution.reference } };
    const steps = resolution.steps;
    const text = foldText(steps.map((step) => step.text).join(' \n '));
    const tokens = wordTokens(text);
    const discard = (code: DossierStepEntryDiscardCode) => ({ ...empty, steps, discard: { code } });

    const words = contentWords(entry.concept);
    if (!words.length || !words.every((word) => hasWord(tokens, word))) return discard('concept_not_in_steps');
    if (!numbersIn(entry.concept).every((value) => quantityWritten(value, undefined, text))) return discard('number_not_in_steps');
    if (entry.dose && !doseWritten(entry.dose, text)) return discard('dose_not_in_steps');
    const eventDate = normalizeStepEntryDate(entry.eventDate);
    if (eventDate === null) return discard('date_invalid');
    if (eventDate && !dateWritten(eventDate, text)) return discard('date_not_in_steps');
    if (entry.subject !== 'patient' && !RELATIVE_FORMS[entry.subject].test(text)) return discard('subject_not_in_steps');
    if (isRelative(entry.reportedBy) && !RELATIVE_FORMS[entry.reportedBy].test(text)) return discard('informant_not_in_steps');

    const anchor = [...words].sort((left, right) => right.length - left.length)[0];
    const conceptSentences = steps.flatMap((step) => sentencesOf(step.text))
        .filter((sentence) => hasWord(wordTokens(sentence), anchor));
    if (entry.subject === 'patient' && conceptSentences.some((sentence) => !PATIENT_MARKER.test(sentence) && relativeOwns(sentence, anchor))) return discard('subject_conflict');
    if (entry.subject !== 'patient' && conceptSentences.length && conceptSentences.every((sentence) => patientOwns(sentence, anchor))) return discard('subject_conflict');
    const doubts: DossierStepEntryDoubtCode[] = [];
    if (entry.subject === 'patient' && conceptSentences.some((sentence) =>
        (ANY_RELATIVE.test(sentence) || headingQualifiers(sentence).family) && !PATIENT_MARKER.test(sentence))) {
        doubts.push('family_context');
    }
    const negatedInSource = conceptSentences.some((sentence) => !negationCues(sentence).next().done);
    if (POSITIVE.has(entry.status) && negatedInSource) doubts.push('negation_in_source');
    if (entry.status === 'negated' && !negatedInSource) doubts.push('negation_not_in_source');
    const suspendedInSource = conceptSentences.some((sentence) => headingQualifiers(sentence).suspended);
    if (entry.status === 'suspended' && !suspendedInSource) doubts.push('suspension_not_in_source');
    if ((entry.status === 'present' || entry.status === 'decided') && suspendedInSource) doubts.push('suspension_in_source');
    const hypothetical = HYPOTHETICAL.test(text);
    const pending = PENDING.test(text);
    if (POSITIVE.has(entry.status) && (hypothetical || pending) && !DECIDED.test(text)) doubts.push('uncertainty_in_source');
    if (entry.status === 'to_evaluate' && hypothetical && !pending) doubts.push('hypothetical_as_pending');
    if (UNCERTAIN.has(entry.status) && !hypothetical && !pending) doubts.push('no_uncertainty_in_source');
    const starts = conceptSentences.flatMap((sentence) => [...sentence.matchAll(START_DATE)].map((match) => normalizeStepEntryDate(match[1])));
    if (eventDate && ['present', 'decided', 'suspended'].includes(entry.status) && starts.length && !starts.includes(eventDate)) doubts.push('start_date_differs');
    if (entry.status === 'undecided_by_source') doubts.push('undecided_by_source');
    else if (DISCORDANT.test(text)) doubts.push('source_discordant');
    return { discard: null, doubts, steps, eventDate };
}

function documentDateCheck(response: DossierStepEntriesResponse, map: DossierStepMap, verified: string | null): DossierStepEntriesVerification['documentDate'] {
    const value = normalizeStepEntryDate(response.documentDate);
    const doubt = (code: DossierDocumentDateDoubtCode) => ({ value: value ?? '', doubt: { code, message: DOSSIER_DOCUMENT_DATE_DOUBT_MESSAGES[code] } });
    if (value === null) return doubt('document_date_invalid');
    if (!value) return { value: verified ?? '', doubt: null };
    if (verified) return value === verified ? { value, doubt: null } : doubt('document_date_differs');
    const text = map.kind === 'paged' ? map.pages.flatMap((page) => page.steps) : map.kind === 'unpaginated' ? map.steps : [];
    return dateWritten(value, foldText(text.map((step) => step.text).join(' \n '))) ? { value, doubt: null } : doubt('document_date_not_in_steps');
}

export function verifyDossierStepEntries(input: DossierStepEntriesVerificationInput): DossierStepEntriesVerification {
    const { map, response } = input;
    const current = map.sourceSha256 === input.currentSourceSha256 && map.kind !== 'unavailable';
    const checked = response.entries.map((entry): Checked => current ? checkEntry(map, entry)
        : { discard: { code: 'map_not_current' }, doubts: [], steps: [], eventDate: '' });
    const statusesByKey = new Map<string, Set<DossierStepEntryStatus>>();
    response.entries.forEach((entry, index) => {
        if (checked[index].discard) return;
        const key = conceptKey(entry);
        statusesByKey.set(key, (statusesByKey.get(key) ?? new Set()).add(entry.status));
    });
    const entries = response.entries.map((entry, index): DossierVerifiedStepEntry => {
        const result = checked[index];
        const codes = [...result.doubts];
        if (!result.discard && (statusesByKey.get(conceptKey(entry))?.size ?? 0) > 1) codes.push('conflicting_status');
        const doubts = Object.freeze([...new Set(codes)].map((code) => Object.freeze({ code, message: DOSSIER_STEP_ENTRY_DOUBT_MESSAGES[code] })));
        return Object.freeze({
            index, entry, eventDate: result.eventDate,
            outcome: result.discard ? 'discarded' : doubts.length ? 'presentable_with_doubts' : 'presentable',
            doubts: result.discard ? Object.freeze([]) : doubts,
            discard: result.discard ? Object.freeze(result.discard) : null,
            steps: Object.freeze(result.steps),
        });
    });
    return Object.freeze({
        schemaVersion: DOSSIER_STEP_ENTRIES_VERIFICATION_SCHEMA,
        sourceSha256: map.sourceSha256,
        abstention: response.abstention,
        documentDate: Object.freeze(documentDateCheck(response, map, input.verifiedDocumentDate)),
        entries: Object.freeze(entries),
        counts: Object.freeze({
            presentable: entries.filter((entry) => entry.outcome === 'presentable').length,
            presentableWithDoubts: entries.filter((entry) => entry.outcome === 'presentable_with_doubts').length,
            discarded: entries.filter((entry) => entry.outcome === 'discarded').length,
        }),
    });
}
