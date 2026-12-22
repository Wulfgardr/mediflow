import type { Attestation } from './clinical-attestation';
import { patientAllergySchema } from './patient-allergies';
import { writtenIsoDates } from './domain/documents/dossier-explicit-date';
import { therapyEvidence } from './domain/documents/therapy-evidence';
import { clinicalFactContext, clinicalSentence, visitSubject, contextReview, isHistoricalTherapy } from './domain/documents/clinical-context-lexicon';
import { dossierFactBlockers, dossierServiceItems, doubtfulDiagnosis } from './domain/documents/dossier-import';
import { declaresDoubt, dossierServiceItemCategory, preparedTokens, verifyPreparedFields } from './domain/documents/dossier-prepared';
import { catalogObservationCode } from './domain/documents/dossier-sections';
import { SERVICE_PRESCRIPTION_CATEGORIES } from './prescription-domain';
import { agentReviewFieldLabels } from './agent-visit-review-labels';

type Kind = 'allergy' | 'therapy' | 'diagnosis' | 'observation' | 'exemption' | 'service_prescription';
const factDateFields = { service_prescription: 'prescribedAt', diagnosis: 'date', observation: 'observedAt' } as const;

function literalQuote(source: string, quote: string): RegExpExecArray[] {
    if (quote.length < 12 || quote.length > 600) return [];
    const pattern = quote.split(/\s+/u).map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('\\s+');
    const start = /^[\p{L}\p{N}]/u.test(quote) ? '(?<![\\p{L}\\p{N}])' : '';
    const end = /[\p{L}\p{N}]$/u.test(quote) ? '(?![\\p{L}\\p{N}])' : '';
    return [...source.matchAll(new RegExp(start + pattern + end, 'giu'))];
}

const comparable = (value: string) => value.normalize('NFC').replace(/[’‘]/gu, "'").replace(/[‐‑]/gu, '-').replace(/\u00ad/gu, '');
const normalized = (value: string) => comparable(value).replace(/\s+/gu, ' ').trim().toLocaleLowerCase('it-IT');

const labelledDate = /\bdata(?:\s+(?:(?:del|della|di)\s+)?(?:prescrizione|visita|prelievo|referto|esame|emissione|dimissione|documento|accettazione|refertazione))?\s*[:.]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{4})\b/giu;

function documentDate(text: string): string | undefined {
    const dates = new Set([...text.matchAll(labelledDate)].map(([, raw]) => {
        if (/^\d{4}-/u.test(raw)) return raw;
        const [day, month, year] = raw.split(/[./-]/u);
        return year + '-' + month.padStart(2, '0') + '-' + day.padStart(2, '0');
    }).filter(value => {
        const date = new Date(value + 'T00:00:00Z');
        return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
    }));
    return dates.size === 1 ? dates.values().next().value : undefined;
}

export function reviewAgentFact(kind: Kind, input: Record<string, string>, pdfText: string, literal: string, fileName = '') {
    const source = comparable(pdfText), quote = comparable(literal);
    const matches = literalQuote(source, quote);
    const [match] = matches;
    if (!match) return null;
    const values = { ...input };
    const written = (value: string | undefined) => Boolean(value && normalized(quote).includes(normalized(value)));
    const context = matches.map(match => clinicalFactContext(kind, values, source, match.index, match.index + match[0].length));
    const blockers: string[] = [];
    let attestation: Attestation | undefined;
    let excluded = false;
    if (kind === 'diagnosis' || kind === 'allergy') {
        const person = visitSubject(source, match.index, match.index + match[0].length);
        excluded = matches.length !== 1 || person.excluded || context.some(row => row.negated) || values.subject === 'familiare';
        const uncertain = declaresDoubt(values.certainty) || doubtfulDiagnosis(source, match.index, match.index + match[0].length)
            || /\b(?:se|qualora|da accertare)\b/iu.test(person.passage);
        const document = Boolean(fileName && fileName.toLowerCase() !== 'nota-visita.pdf');
        const by = person.by ?? (document ? undefined : 'clinician');
        const confirmed = document && (!person.by || /\b(?:confermat[oa]|documentat[oa])\b/iu.test(person.passage));
        attestation = { status: uncertain ? 'to_verify' : confirmed ? 'documented' : 'reported', ...(by ? { by } : {}) };
        if (excluded || matches.length !== 1) blockers.push('Controlla a chi si riferisce il passaggio.');
        if (!excluded && matches.length === 1) context[0]!.family = false;
        if (kind === 'allergy') {
            if (!patientAllergySchema.safeParse(values).success || !written(values.substance)
                || !/\ballergic?[oaie]?\b/iu.test(quote) || values.reaction && !written(values.reaction)) {
                blockers.push('Controlla sostanza e reazione nella fonte.');
            }
            return { values, blockers, askPhysician: [], excluded, attestation };
        }
    }
    const fix = ['therapy', 'observation', 'diagnosis'].includes(kind) ? 'correggi la voce o scartala' : 'scarta la voce e inseriscila dalla scheda';
    const label = (field: string) => '«' + (agentReviewFieldLabels[field] ?? field) + '»';
    const phrase = { missing: (field: string) => `Manca ${label(field)}: ${fix}.`, invalidDate: (field: string) => `Data ${label(field)} non valida: ${fix}.` };
    const date = documentDate(source);
    if (kind === 'therapy') {
        const evidence = matches.map((hit, index) => therapyEvidence(clinicalSentence(source, hit.index, hit.index + hit[0].length).passage, context[index]!.suspended, fileName.toLowerCase() === 'nota-visita.pdf'));
        const first = evidence[0]!;
        delete values.documentedSuspension;
        delete values.startDate;
        delete values.reportedOn;
        delete values.reportSource;
        const start = /\b(?:dal|iniziat\w* il)\s+(\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{4})\b/iu.exec(quote);
        if (start && input.startDate && writtenIsoDates(start[1]!).has(input.startDate)) values.startDate = input.startDate;
        values.status = first.status || (!first.conditional && values.startDate && input.status === 'active' && !/\bprescri\w*/iu.test(quote) ? 'active' : '');
        if (first.status === 'suspended') values.documentedSuspension = 'true';
        if (date && first.status !== 'suspended') {
            values.reportedOn = date;
            values.reportSource = first.reportSource;
        }
        if (evidence.some(row => row.status !== first.status || row.reportSource !== first.reportSource)
            || first.status && input.status && input.status !== first.status) blockers.push('Verifica lo stato della terapia nella fonte.');
    } else if (kind !== 'exemption') {
        values[factDateFields[kind]] ||= date ?? '';
    }
    if (kind === 'diagnosis' && (declaresDoubt(values.certainty) || matches.length !== 1)) {
        blockers.push('Verifica la diagnosi nel documento.');
    }
    const { serviceName = '', items = '' } = values;
    if (kind === 'service_prescription') {
        values.category ||= dossierServiceItemCategory(serviceName);
        if (!SERVICE_PRESCRIPTION_CATEGORIES.some(category => category === values.category)) blockers.push('Controlla la categoria della prestazione.');
        if (dossierServiceItems(items).some(line => !written(line))) blockers.push('Voci della prestazione da verificare sulla fonte.');
        if (![values.clinicalQuestion, values.priority].filter(Boolean).every(written)) blockers.push('Controlla quesito e priorità della prestazione sulla fonte.');
    }
    if (kind === 'diagnosis' && (values.code || values.system) && (!values.system || !written(values.code) || !written(values.system))) {
        blockers.push('Codice della diagnosi da verificare sulla fonte.');
    }
    if (kind === 'observation') {
        const { display = '', unit = '', value = '' } = values;
        const coded = catalogObservationCode(display, unit, value);
        if (coded && (!values.code || values.code === coded.code) && (!values.unitCode || values.unitCode === coded.unitCode)) {
            values.code = coded.code;
            values.unitCode = coded.unitCode;
        } else if (!values.unitCode || !written(values.code) || (coded && values.code !== coded.code)) {
            blockers.push('Codice dell’osservazione da verificare sulla fonte.');
        }
        if ([values.refLow, values.refHigh, values.refText].some(value => value && !written(value))) {
            blockers.push('Intervallo di riferimento da verificare sulla fonte.');
        }
    }
    if (kind === 'exemption') {
        values.code = (values.code ?? '').toUpperCase();
        if (!/^[A-Z0-9]{2,8}(?:\.[A-Z0-9]{1,8}){0,2}$/u.test(values.code)
            || !/\besen(?:zione|zioni|te)\b/iu.test(quote) || !written(values.code)) {
            blockers.push('Codice di esenzione da verificare sulla fonte.');
        }
    }
    const citation = { body: source, start: match.index, end: match.index + match[0].length, date, context: context[0]! };
    const verified = kind === 'service_prescription'
        ? verifyPreparedFields(kind, { ...values, serviceName: comparable(serviceName), items: comparable(items) }, [], { ...citation, date: date ?? null })
        : verifyPreparedFields(kind, values, preparedTokens(match[0]).map(token => token.text), kind === 'diagnosis' ? citation : undefined);
    const doubtful = kind === 'diagnosis' && matches.some(m => doubtfulDiagnosis(source, m.index, m.index + m[0].length)
        || /\b(?:un terzo|il vicino(?!\s+al)|la vicina(?!\s+al)|vicin[oa] di casa|se|qualora|sospett\w*|possibile)\b/iu.test(clinicalSentence(source, m.index, m.index + m[0].length).passage));
    if (doubtful) blockers.push('Verifica la diagnosi nel documento.');
    if (verified.check !== 'ok' || verified.drop.length || values.subject && values.subject !== 'paziente') {
        blockers.push(`Valori o persona diversi dal passaggio citato: ${fix}.`);
    }
    if (kind === 'therapy') {
        if (/\bal bisogno\b/iu.test(quote) && !/\bal bisogno\b/iu.test(values.dosage ?? '')) values.dosage = [values.dosage, 'al bisogno'].filter(Boolean).join(' ');
        values.dosage ||= 'non indicata nel documento';
    }
    const askPhysician = kind === 'therapy' && !values.status ? ['status'] : [];
    for (const evidence of context) {
        const contextualValues = { ...values, ...(kind === 'diagnosis' && values.code ? { documentCode: values.code, documentSystem: values.system, codeSelection: 'document' } : {}), contextReview: contextReview(evidence, kind === 'therapy' && isHistoricalTherapy(values.status)) };
        blockers.push(...dossierFactBlockers({ factId: '', kind, values: contextualValues, negated: evidence.negated, origin: 'prepared', evidence: null, decision: 'pending' }, { askPhysician: kind === 'therapy' && (date || values.documentedSuspension) ? [...askPhysician, 'startDate'] : askPhysician, phrase }));
    }
    return { values, blockers: [...new Set(blockers)], askPhysician, attestation, excluded };
}
