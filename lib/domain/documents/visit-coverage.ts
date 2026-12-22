import { matchClinicalEntry, type ClinicalEntryIndex } from '../../clinical-entry-matcher';
import { extractVisitMedicationCandidates } from '../../visit-transcript-draft';
import { hasNegation, hasSuspension } from './clinical-context-lexicon';
import { parseMedicationItem, segmentDossierSections, SOURCE_DOUBT, splitSectionItems } from './dossier-sections';
import { ANY_RELATIVE, PATIENT_MARKER } from './dossier-step-entries-verifier';
import { groundDiagnosisInText } from './historical-diagnosis-grounding';
import { identityName, sameClinicalText, sameDosage, sameDrug, normalizeDosage } from './dossier-clinical-equality';
import { currentPresence, unreadableClinicalRow } from './dossier-import';

export type VisitSource = { sourceId: string; visitId: string; text: string; date?: string; title?: string; decisions?: Decision[] };
export type VisitChart = {
    diagnoses?: { description?: string; code?: string; system?: string }[] | null;
    allergies?: { substance: string }[] | null;
    therapies?: { id?: string; drugName: string; activePrinciple?: string; dosage: string; status: string }[] | null;
    checkups?: { title: string }[] | null;
    exemptions?: string[] | null;
};
const order = ['allergy','therapy','diagnosis','checkup','observation','service','exemption','context'] as const;
type Kind = typeof order[number];
type Reference = Omit<VisitSource, 'text' | 'decisions'> & { start: number; end: number; quote: string };
type Decision = { sourceId: string; quote: string; kind: string; label: string; pending?: boolean; dosage?: string; status?: string };
export type VisitMention = Reference & {
    therapyId?: string; references: Reference[]; kind: Kind; label: string; dosage: string; suspended: boolean;
    reason: 'missing' | 'different' | 'uncertain' | 'unreadable';
    subject: 'patient' | 'relative' | 'unknown'; reportedBy?: 'patient' | 'caregiver' | 'clinician';
};

const adjective = new Map([
    ['diabetic', 'diabete'], ['ipertes', 'ipertensione'], ['cardiopatic', 'cardiopatia'],
    ['epilettic', 'epilessia'], ['asmatic', 'asma'], ['ipotiroide', 'ipotiroidismo'],
]);
const condition = /\b(?:(diabetic|ipertes|cardiopatic|epilettic|asmatic|ipotiroide)[oa](?: (?:di )?tipo (1|2|I{1,2}))?|epilessia|cardiopatia ischemica|insufficienza cardiaca|broncopneumopatia cronica ostruttiva|insufficienza renale cronica|fibrillazione atriale|ictus ischemico|infarto miocardico|osteoporosi|dislipidemia|morbo di parkinson|demenza senile|artrosi|gonartrosi|ipertensione arteriosa)\b/giu;
const stage = /^\s+(?:(?:allo? |di )?stadio\s+)?(?:G[1-5][ab]?|[1-5]|I{1,3}|IV|V)\b|^\s+(?:di )?(?:primo|secondo|terzo|quarto|quinto) stadio\b/iu;
const allergen = /\b(?:allergi(?:a|e|c[oa])|intolleranz[ae]|intollerante)\s+(?=a)/iu;
const preposition = /^(?:a(?:d|l|llo|lla|i|gli|lle)?\s+|all['’]\s*)/iu;
const plan = /\b(?:controllo|rivalutare|ricontrollare|follow[- ]?up|ci rivediamo (?:a|tra|fra)|torn[ai] (?:fra|tra)|rivedere (?:fra|tra))\b/iu;
const exam = /\b(?:visita (?:specialistica|\p{L}+ica|\p{L}+atra)|ecografia|ecodoppler|ecocardiogramma|radiografia|risonanza magnetica|TC|TAC|RMN?|RX|ECG|elettrocardiogramma|emocromo|creatinina|elettroliti|glicemia|emoglobina glicata|HbA1c|TSH|esame urine|profilo lipidico|esami (?:ematici|del sangue|di laboratorio))\b/iu;
const requests = /\b(?:prescriv\w*|eseguire|richied\w*|programmare|prenotare|consiglio|da fare|si richiede)\b/iu;
const measures = /^(?:PA|glicemia|SpO2|FC|HbA1c)\s*[:=]?\s*\d/iu;
const change = /\b(?:sostitui(?:to|sce|re)\s+(.+?)\s+con|passa(?:to)?\s+da\s+(.+?)\s+a)\s+/iu;
const stop = /\b(?:non (?:prende|assume) più|sospes[oa]|interrott[oa]|smette|sospende|interrompe)(?!\p{L})/iu;
const newAssertion = /^(?:(?:ora|ma|e|attualmente)\s+)*(?:assume|prosegue|prende|ha|presenta|continua|riferisce|(?:il |la )?(?:paziente|assistit[oa]))\b/iu;
const relativeReport = /\b(?:riferisce|segnala|dice|racconta) (?:che |di )/iu;
const reaction = /^(?:rash|orticaria|gonfiore|edema|reazione|anafilassi|eritema|prurito|pomfi|con |ha avuto|comparsa|riferisce )/iu;
const excludedText = /\b(?:opuscolo|materiale informativo|brochure|educazione sanitaria|familiari|terzi|vicin[oa]|amic[oa])\b|familiarità/iu;
const doubts = /\b(?:se|consigli\w*|occasionale|al bisogno|in ps|pronto soccorso|somministrat\w*|forse|esiti di)\b/iu;
const clause = /(?:[^.,]|[.,](?=\d))+?(?=\s+(?:ma|e|però)\s+(?=(?:ora )?(?:assume|prosegue|prende|ha|presenta|continua|(?:il |la )?paziente)\b)|[.,](?!\d)|$)/giu;
const headingPattern = /^(?:[SOAP]|problemi|allergie|farmaci|controlli|diagnosi|esami|terapia)\s*:\s*/iu;

function* fragments(text: string) {
    const sections = segmentDossierSections(text, true);
    let heading = '';
    for (const line of splitSectionItems(text, 0, text.length)) {
        let excluded = false;
        for (const part of line.text.matchAll(clause)) {
            const quote = part[0].trim();
            const start = line.start + part.index + part[0].indexOf(quote);
            const prefix = headingPattern.exec(quote)?.[0] ?? '';
            const body = quote.slice(prefix.length).trim();
            const section = sections.find(s => s.labelStart <= start && start < s.end);
            if (prefix || /\.\s*$/u.test(line.text.slice(0, part.index))) {
                heading = prefix.replace(/\s*:\s*$/u, '').toLowerCase();
                excluded = false;
            }
            if (newAssertion.test(body)) excluded = false;
            const relative = ANY_RELATIVE.test(body.toLowerCase()) || /\bcaregiver\b/iu.test(body);
            const report = relative && relativeReport.test(body);
            const ambiguous = report && /\b(?:di |che (?:lui|lei) )/iu.test(body);
            if (excludedText.test(body) || (relative && !report) || (hasNegation(body) && !stop.test(body))) excluded = true;
            if (excluded || !body || /^(?:nessun[oa]?|ignot[oe])$/iu.test(body)) continue;
            if (section?.kind === 'anamnesis_family' && !PATIENT_MARKER.test(body.toLowerCase())) continue;
            const reporter = report ? 'caregiver' : /paziente riferisce/iu.test(body) ? 'patient' : undefined;
            const doubt = ambiguous || SOURCE_DOUBT.test(body) || doubts.test(body) || /consigliat/iu.test(section?.label ?? '');
            yield { body, heading, section, doubt, reporter, ambiguous, quote, start, end: start + quote.length } as const;
        }
    }
}

type Fragment = ReturnType<typeof fragments> extends Generator<infer F> ? F : never;
type Add = (kind: Kind, label: string, uncertain?: boolean, dosage?: string, suspended?: boolean, code?: string) => void;

function diagnoses(body: string, heading: string, matches: ReturnType<typeof matchClinicalEntry>['candidates'], add: Add) {
    const covered = new Set<number>();
    for (const hit of body.matchAll(condition)) {
        const name = adjective.get(hit[1]?.toLowerCase() ?? '');
        const type = hit[2] ? ' tipo ' + hit[2] : '';
        const suffix = stage.exec(body.slice(hit.index + hit[0].length))?.[0] ?? '';
        add('diagnosis', (name ?? hit[0]) + type + suffix, !name && !['a','problemi','diagnosi'].includes(heading));
        covered.add(hit.index);
    }
    for (const { category, span, code } of matches) {
        const label = body.slice(span.start, span.end);
        if (category === 'exemption') add('exemption', label, false, '', false, code);
        if (category !== 'diagnosis' || covered.has(span.start)) continue;
        const suffix = stage.exec(body.slice(span.end))?.[0] ?? '';
        const explicit = /\b(?:affett[oa] da|soffre di|diagnosi di|presenta)\b/iu.test(body) || ['a','problemi','diagnosi'].includes(heading);
        add('diagnosis', label + suffix, !explicit || groundDiagnosisInText(body, { description: label }).class !== 'explicit', '', false, suffix ? '' : code);
    }
}

function medications({ body, heading, section }: Fragment, matches: ReturnType<typeof matchClinicalEntry>['candidates'], add: Add) {
    const swap = change.exec(body);
    const stopped = stop.test(body) || hasSuspension(body) || /sospes/iu.test(section?.label ?? '');
    const taking = extractVisitMedicationCandidates(body)[0];
    const list = section?.kind === 'medication' || heading === 'farmaci';
    const spans = matches.filter(m => m.category === 'drug').flatMap(m => m.mentions.map(item => item.span));
    const drugs = [...new Map(spans.map(s => [s.start, s])).values()].sort((a, b) => a.start - b.start);
    if (swap && drugs.length < 2) {
        for (const [i, part] of [swap[1] ?? swap[2] ?? '', body.slice(swap.index + swap[0].length)].entries()) {
            const { drugName, dosage } = parseMedicationItem(part);
            if (drugName) add('therapy', drugName, true, dosage, i === 0);
        }
        return;
    }
    if (!drugs.length) {
        const { drugName, dosage } = parseMedicationItem(body);
        const unknown = drugName.replace(/^.*?\b(?:non prende più|non assume più|assume|prende|sospende|prosegue|smette)\s+/iu, '').replace(/\s+(?:sospes[oa]|se\s+.*)$/iu, '');
        if (/^somministrazione in (?:ps|pronto soccorso)$/iu.test(body)) add('therapy', '', true);
        else if (taking || stopped || list || /^\p{L}+ se (?:febbre|dolore)/iu.test(body)) add('therapy', stopped ? unknown : taking?.drugQuery ?? unknown, true, dosage, stopped);
        return;
    }
    for (const [i, span] of drugs.entries()) {
        const next = drugs[i + 1];
        const segment = body.slice(span.start, next?.start).replace(/\s+(?:e|ed|con|a|più)\s*$/iu, '');
        const label = body.slice(span.start, span.end);
        const ambiguousDose = drugs.length > 1 && /\b(?:entrambi|ciascuno|in totale)\b/iu.test(body);
        const dosage = ambiguousDose ? '' : parseMedicationItem(segment).dosage || /\d+(?:[.,]\d+)?\s*unità/iu.exec(segment)?.[0] || '';
        const suspended = swap ? span.start < swap.index + swap[0].length : stopped;
        add('therapy', label, ambiguousDose || !(taking || dosage || suspended || swap || list), dosage, suspended);
    }
}

function extract(fragment: Fragment, index: ClinicalEntryIndex, add: Add) {
    const { body, heading } = fragment;
    const allergy = allergen.exec(body);
    if (allergy || heading === 'allergie') {
        if (!allergy && reaction.test(body)) return;
        const substances = body.slice(allergy ? allergy.index + allergy[0].length : 0);
        for (const substance of substances.split(/\s+(?:e|ed|oppure)\s+/iu)) add('allergy', substance.replace(preposition, '').trim());
        return;
    }
    if (measures.test(body)) return add('observation', body);
    if (/^(?:vive sol[oa]|assistenza domiciliare|caregiver:)/iu.test(body)) return add('context', body);
    if (heading === 'esami' || (exam.test(body) && (heading === 'p' || requests.test(body)))) {
        for (const item of body.split(/\s+(?:e|ed)\s+/iu)) add('service', item.replace(requests, '').trim());
        return;
    }
    if (plan.test(body) || heading === 'controlli') return add('checkup', body);
    const matches = matchClinicalEntry(body, index).candidates;
    diagnoses(body, heading, matches, add);
    medications(fragment, matches, add);
}

function alreadyRecorded(chart: VisitChart, kind: Kind, label: string, code: string) {
    if (kind === 'allergy') return chart.allergies?.some(a => sameClinicalText(a.substance, label));
    if (kind === 'checkup') return chart.checkups?.some(c => sameClinicalText(c.title, label));
    if (kind !== 'diagnosis' && kind !== 'exemption') return false;
    if (kind === 'diagnosis' && code && chart.diagnoses?.some(d => d.system === 'ICD-11' && d.code === code)) return true;
    return currentPresence({ factId: 'visit', kind, origin: 'parser:section', decision: 'pending', evidence: null, negated: false,
        values: kind === 'diagnosis' ? { description: label } : { code } }, '', {
        diagnoses: chart.diagnoses ?? [], exemptions: chart.exemptions ?? [], entries: [], therapies: [], observations: [], servicePrescriptions: [], prostheticPrescriptions: [],
    })?.status === 'already_present';
}

function coverageChart(chart: VisitChart, index: ClinicalEntryIndex) {
    const principle = (name: string) => {
        const drugs = matchClinicalEntry(name, index).candidates.filter(c => c.category === 'drug' && c.span.start === 0 && c.span.end === name.length);
        return drugs.length === 1 ? drugs[0]!.label : name;
    };
    const lists = { diagnosis: chart.diagnoses, allergy: chart.allergies, therapy: chart.therapies, checkup: chart.checkups, exemption: chart.exemptions };
    const unreadable = new Set(Object.entries(lists).filter(([, rows]) => rows === null ||
        rows?.some(row => unreadableClinicalRow(typeof row === 'string' ? { code: row } : row))).map(([kind]) => kind));
    const therapies = unreadable.has('therapy') ? [] : (chart.therapies ?? []).map(t => ({ ...t, activePrinciple: principle(t.activePrinciple || t.drugName) }));
    return { principle, unreadable, therapies };
}

export function visitCoverage(sources: VisitSource[], chart: VisitChart, index: ClinicalEntryIndex, decisions: Decision[] = []) {
    const result = new Map<string, VisitMention>();
    const { principle, unreadable, therapies } = coverageChart(chart, index);
    for (const { text, decisions: proposals = decisions, ...source } of sources) {
        for (const fragment of fragments(text)) {
            const { quote, start, end, doubt, reporter } = fragment;
            const ref = { ...source, quote, start, end };
            extract(fragment, index, (kind, label, uncertain = false, dosage = '', suspended = false, code = '') => {
                const drug = kind === 'therapy';
                const name = drug ? principle(label) : label;
                const status = suspended ? 'suspended' : 'active';
                const equivalent = (other: { dosage?: string; status?: string }) =>
                    (other.status ?? 'active') === status && (!dosage || sameDosage(other.dosage, dosage));
                const key = JSON.stringify([source.visitId, kind, identityName(name), normalizeDosage(dosage), suspended]);
                if (proposals.some(d => {
                    if (d.sourceId !== source.sourceId || d.kind !== kind) return false;
                    if (!d.pending) return d.quote === quote && sameClinicalText(label, d.label);
                    return drug ? sameClinicalText(name, principle(d.label)) && equivalent(d) : sameClinicalText(label, d.label);
                })) return;
                const previous = result.get(key);
                if (previous) { previous.references.push(ref); return; }
                let reason: VisitMention['reason'] = doubt || uncertain ? 'uncertain' : 'missing';
                const matches = drug ? therapies.filter(t => sameDrug(t, { drugName: label, activePrinciple: name })) : [];
                if (unreadable.has(kind)) reason = 'unreadable';
                else if (matches.some(equivalent) || alreadyRecorded(chart, kind, label, code)) return;
                else if (matches.length && !doubt) reason = 'different';
                const therapyId = matches[0]?.id;
                result.set(key, { ...ref, references: [ref], kind, label, dosage, suspended, reason, subject: fragment.ambiguous ? 'unknown' : 'patient',
                    ...(therapyId && { therapyId }), ...(reporter && { reportedBy: reporter }) });
            });
        }
    }
    return [...result.values()].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}
