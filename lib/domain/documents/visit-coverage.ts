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
    therapies?: { drugName: string; activePrinciple?: string; dosage: string; status: string }[] | null;
    checkups?: { title: string }[] | null;
    exemptions?: string[] | null;
};
const order = ['allergy','therapy','diagnosis','checkup','observation','service','exemption','context'] as const;
type Kind = typeof order[number];
type Reference = Omit<VisitSource, 'text' | 'decisions'> & { start: number; end: number; quote: string };
type Decision = { sourceId: string; quote: string; kind: string; label: string };
export type VisitMention = Reference & {
    references: Reference[]; kind: Kind; label: string; dosage: string; suspended: boolean;
    reason: 'missing' | 'different' | 'uncertain' | 'unreadable';
    subject: 'patient' | 'relative' | 'unknown'; reportedBy?: 'patient' | 'caregiver' | 'clinician';
};

export function visitCoverage(sources: VisitSource[], chart: VisitChart, index: ClinicalEntryIndex, decisions: Decision[] = []) {
    const result = new Map<string, VisitMention>();
    const principle = (name: string) => {
        const drugs = matchClinicalEntry(name, index).candidates.filter(c => c.category === 'drug' && c.span.start === 0 && c.span.end === name.length);
        return drugs.length === 1 ? drugs[0]!.label : name;
    };
    const lists = { diagnosis: chart.diagnoses, allergy: chart.allergies, therapy: chart.therapies, checkup: chart.checkups, exemption: chart.exemptions };
    const unreadable = new Set(Object.entries(lists).filter(([, rows]) => rows === null ||
        rows?.some(row => unreadableClinicalRow(typeof row === 'string' ? { code: row } : row))).map(([kind]) => kind));
    const therapies = unreadable.has('therapy') ? [] : chart.therapies?.map(t => ({ ...t, activePrinciple: principle(t.activePrinciple || t.drugName) }));
    for (const { text, decisions: resolved = decisions, ...source } of sources) {
        const sections = segmentDossierSections(text, true);
        let heading = '';
        for (const line of splitSectionItems(text, 0, text.length)) {
            let excluded = false;
            for (const part of line.text.matchAll(/(?:[^.,]|[.,](?=\d))+/gu)) {
                const quote = part[0].trim();
                const start = line.start + part.index + part[0].indexOf(quote);
                const ref = { ...source, quote, start, end: start + quote.length };
                const prefix = /^(?:[SOAP]|problemi|allergie|farmaci|controlli|diagnosi|esami|terapia)\s*:\s*/iu.exec(quote);
                if (/[.]\s*$/u.test(line.text.slice(0, part.index))) heading = '';
                if (prefix) heading = prefix[0].slice(0, prefix[0].indexOf(':')).trim().toLowerCase();
                const body = quote.slice(prefix?.[0].length).trim();
                const section = sections.find(s => s.labelStart <= start && start < s.end);
                if (prefix || /[.]\s*$/u.test(line.text.slice(0, part.index))) excluded = false;
                const relative = ANY_RELATIVE.test(body.toLowerCase()) || /\bcaregiver\s+riferisce/iu.test(body);
                const caregiver = relative && /\briferisce che (?:il |la )?(?:paziente|assistit[oa])\b/iu.test(body);
                if (section?.kind === 'anamnesis_family' || (relative && !caregiver) || /\b(opuscolo|materiale informativo|brochure|educazione sanitaria|familiari|terzi|vicin[oa]|amic[oa])\b|familiarità/iu.test(body)) excluded = true;
                if (!body || excluded || /^(?:nessun[oa]?|ignot[oe]|non not[eo])$/iu.test(body)) continue;
                const stop = /\bnon (?:prende|assume) più/iu.test(body);
                if (!stop && hasNegation(body)) { excluded = true; continue; }
                const suspended = stop || /sospes/iu.test(section?.label ?? '') || hasSuspension(body) || /\b(sospes[oa]|interrott[oa])\b/iu.test(body);
                const doubt = SOURCE_DOUBT.test(body) || /consigliat/iu.test(section?.label ?? '') || /\b(se|consigli\w*|occasionale|al bisogno|in ps|pronto soccorso|somministrat\w*|forse)\b/iu.test(body);
                const reportedBy = caregiver ? 'caregiver' : PATIENT_MARKER.test(body.toLowerCase()) && /riferisce/iu.test(body) ? 'patient' : undefined;
                function add(kind: Kind, label: string, uncertain = false, dosage = '', code = '') {
                    const drug = kind === 'therapy';
                    const name = drug ? principle(label) : label;
                    const key = JSON.stringify([source.visitId, kind, identityName(name), normalizeDosage(dosage), drug && suspended, doubt || uncertain]);
                    if (resolved.some(d => d.sourceId === source.sourceId && d.quote === quote && d.kind === kind && sameClinicalText(label, d.label))) return;
                    const previous = result.get(key);
                    if (previous) { previous.references.push(ref); return; }
                    let reason: VisitMention['reason'] = doubt || uncertain ? 'uncertain' : 'missing';
                    if (unreadable.has(kind)) reason = 'unreadable';
                    else if (drug) {
                        const matches = therapies?.filter(t => sameDrug(t, { drugName: label, activePrinciple: name })) ?? [];
                        if (matches.some(t => t.status === (suspended ? 'suspended' : 'active') && (!dosage || sameDosage(t.dosage, dosage)))) return;
                        if (matches.length && !doubt) reason = 'different';
                    } else if (kind === 'diagnosis' || kind === 'exemption') {
                        const presence = currentPresence({ factId: source.sourceId, kind, origin: 'parser:section', decision: 'pending', evidence: null, negated: false,
                            values: kind === 'diagnosis' ? { description: label } : { code } }, '', {
                            diagnoses: chart.diagnoses ?? [], exemptions: chart.exemptions ?? [], entries: [], therapies: [], observations: [], servicePrescriptions: [], prostheticPrescriptions: [],
                        });
                        if (presence?.status === 'already_present') return;
                        if (kind === 'diagnosis' && code && chart.diagnoses?.some(d => d.system === 'ICD-11' && d.code === code)) return;
                    } else if (kind === 'allergy' && chart.allergies?.some(a => sameClinicalText(a.substance, label))) return;
                    else if (kind === 'checkup' && chart.checkups?.some(c => sameClinicalText(c.title, label))) return;
                    result.set(key, { ...ref, references: [ref], kind, label, dosage, suspended: drug && suspended, reason, subject: 'patient', ...(reportedBy ? { reportedBy } : {}) });
                }
                const allergy = /\b(?:allergi(?:a|c[oa])|intolleranza)\s+(?:a|ad)\s+(.+)/iu.exec(body);
                if (allergy || heading === 'allergie') { add('allergy', allergy?.[1] ?? body); continue; }
                if (/\b(controllo|rivalutare|ricontrollare|follow[- ]?up)\b/iu.test(body) || heading === 'controlli') { add('checkup', body); continue; }
                if (/^(?:vive sol[oa]|assistenza domiciliare|caregiver:)/iu.test(body)) { add('context', body); continue; }
                if (heading === 'esami' || /^(?:prescrivere|eseguire|richiedo)\s/iu.test(body)) { add('service', body); continue; }
                if (/^(?:PA|glicemia|SpO2|FC|HbA1c)\s*[:=]?\s*\d/iu.test(body)) { add('observation', body); continue; }
                const matches = matchClinicalEntry(body, index).candidates;
                const { drugName, dosage } = parseMedicationItem(body);
                const medication = extractVisitMedicationCandidates(body)[0];
                let foundDrug = false;
                for (const match of matches) {
                    const label = body.slice(match.span.start, match.span.end);
                    if (match.mentions[0]?.context === 'negated' && !stop) continue;
                    if (match.category === 'diagnosis') {
                        const explicit = /^(?:affett[oa] da|soffre di|diagnosi di|presenta|IRC G\d)/iu.test(body) || ['a','problemi','diagnosi'].includes(heading);
                        const stage = /^\s+G[1-5][ab]?\b/iu.exec(body.slice(match.span.end));
                        add('diagnosis', label + (stage?.[0] ?? ''), !explicit || groundDiagnosisInText(body, { description: label }).class !== 'explicit', '', stage ? '' : match.code);
                    }
                    if (match.category === 'exemption') add('exemption', label, false, '', match.code);
                    if (match.category === 'drug') {
                        foundDrug = true;
                        const multiple = matches.filter(m => m.category === 'drug').length > 1;
                        add('therapy', label, multiple || !(medication || dosage || suspended || section?.kind === 'medication'), multiple ? '' : dosage);
                    }
                }
                if (foundDrug) continue;
                const unknown = drugName.replace(/^.*?\b(?:non prende più|non assume più|assume|prende|sospende|prosegue)\s+/iu, '').replace(/\s+(?:sospes[oa]|se\s+.*)$/iu, '');
                if (medication || suspended || section?.kind === 'medication' || heading === 'farmaci' || /^(?:somministrazione in (?:ps|pronto soccorso)|\p{L}+ se (?:febbre|dolore))/iu.test(body)) {
                    add('therapy', /^(?:somministrazione in ps|somministrazione in pronto soccorso)$/iu.test(body) ? '' : stop ? unknown : medication?.drugQuery ?? unknown, true, dosage);
                }
            }
        }
    }
    return [...result.values()].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}
