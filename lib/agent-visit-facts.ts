import { isDictation, type Attestation } from './clinical-attestation';
import { ALLERGY_SEVERITY_LABELS, patientAllergySchema } from './patient-allergies';
import { writtenIsoDates } from './domain/documents/dossier-explicit-date';
import { therapyEvidence } from './domain/documents/therapy-evidence';
import { clinicalFactContext, clinicalSentence, visitNegation, visitSubject, contextReview, isHistoricalTherapy, separateDenial } from './domain/documents/clinical-context-lexicon';
import { dossierFactBlockers, dossierServiceItems, doubtfulDiagnosis } from './domain/documents/dossier-import';
import { declaresDoubt, dossierServiceItemCategory, preparedTokens, verifyPreparedFields } from './domain/documents/dossier-prepared';
import { catalogObservationCode } from './domain/documents/dossier-sections';
import { SERVICE_PRESCRIPTION_CATEGORIES } from './prescription-domain';
import { agentReviewFieldLabels } from './agent-visit-review-labels';

type Kind = 'allergy' | 'therapy' | 'diagnosis' | 'observation' | 'exemption' | 'service_prescription';
const STATUS_UNCLEAR = 'Verifica lo stato della terapia nella fonte.';
const factDateFields = { service_prescription: 'prescribedAt', diagnosis: 'date', observation: 'observedAt' } as const;

function literalQuote(source: string, quote: string): RegExpExecArray[] {
    if (quote.length < 12 || quote.length > 600) return [];
    const pattern = quote.split(/\s+/u).map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('\\s+');
    const start = /^[\p{L}\p{N}]/u.test(quote) ? '(?<![\\p{L}\\p{N}])' : '';
    const end = /[\p{L}\p{N}]$/u.test(quote) ? '(?![\\p{L}\\p{N}])' : '';
    return [...source.matchAll(new RegExp(start + pattern + end, 'giu'))];
}

const comparable = (value: string) => value.normalize('NFC').replace(/[’‘]/gu, "'").replace(/[‐‑]/gu, '-').replace(/\u00ad/gu, '');
const rewritten: Record<string, string> = { '→': '->', '←': '<-', '↔': '<->', '≥': '>=', '≤': '<=', '≠': '!=', '≈': '~', '\u2014': '-', '–': '-', '−': '-', '“': '"', '”': '"',
    'α': 'alfa', 'β': 'beta', 'γ': 'gamma', 'δ': 'delta', 'Δ': 'delta', 'μ': 'u', '✓': 'OK', '✔': 'OK', '✗': 'NO', '✘': 'NO' };
const dictated = (value: string) => value.normalize('NFKC').replace(/\P{ASCII}/gu, sign => rewritten[sign] ?? sign).replace(/\.{2,}/gu, '…');

function spokenText(transcripts: string[], quote: string) {
    const cited = [...quote.matchAll(/\p{L}{4,}|\p{Lu}{2,}/gu)].map(([word]) => word.slice(0, 5).toLowerCase());
    return dictated(transcripts.join('\n\n'))
        .replace(/(?<![.!?]\s*)(?<=(^[\p{L} '’(),/.-]*:)?)\s*[\r\n]\s*(?=\p{Ll})/gmu, (_, heading?: string) => heading ? '\n' : ' ')
        .replace(/(?<=[.!?…])\s+(?=(?:il|la) paziente\b)/giu, '\n')
        .replace(separateDenial, (cue: string, object: string) => cited.some(word => object.toLowerCase().includes(word)) ? cue : '');
}

const normalized = (value: string) => comparable(value).replace(/\s+/gu, ' ').trim().toLocaleLowerCase('it-IT');

const labelledDate = /\bdata(?:\s+(?:(?:del|della|di)\s+)?(?:prescrizione|visita|prelievo|referto|esame|emissione|dimissione|documento|accettazione|refertazione))?\s*[:.]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{4})\b/giu;

function documentDate(text: string): string | undefined {
    const dates = new Set([...text.matchAll(labelledDate)].flatMap(([, raw]) => [...writtenIsoDates(raw)]).filter(date => date !== null));
    return dates.size === 1 ? dates.values().next().value : undefined;
}

export function reviewAgentFact(kind: Kind, input: Record<string, string>, pdfText: string, literal: string, fileName = '', transcripts: string[] = []) {
    const date = documentDate(comparable(pdfText));
    const written = readAgentFact(kind, input, pdfText, literal, fileName, date);
    if (!written || !transcripts.length) return written;
    const spoken = Object.fromEntries(Object.entries(input).map(([field, value]) => [field, dictated(value)]));
    const heard = readAgentFact(kind, spoken, spokenText(transcripts, literal), dictated(literal), 'trascrizione-visita.pdf', date);
    if (!heard) return !isDictation(fileName) ? written
        : { ...written, reviewBlockers: [...written.reviewBlockers, 'Il passaggio citato non si trova nella trascrizione: controlla a chi si riferisce.'] };
    const rows = [written, heard], { status } = written.values;
    const doubts = status && (heard.conditional || heard.values.status && heard.values.status !== status) ? [STATUS_UNCLEAR] : [];
    return { ...written, reviewBlockers: [...new Set([...rows.flatMap(row => row.reviewBlockers), ...doubts])], excluded: rows.some(row => row.excluded),
        attestation: rows.find(row => row.attestation?.status === 'to_verify')?.attestation ?? written.attestation };
}

function readAgentFact(kind: Kind, input: Record<string, string>, pdfText: string, literal: string, fileName: string, date: string | undefined) {
    const source = comparable(pdfText), quote = comparable(literal);
    const matches = literalQuote(source, quote);
    const [match] = matches;
    if (!match) return null;
    const values = { ...input };
    const written = (value: string | undefined) => Boolean(value && normalized(quote).includes(normalized(value)));
    const context = matches.map(match => clinicalFactContext(kind, values, source, match.index, match.index + match[0].length));
    const blockers: string[] = [];
    let attestation: Attestation | undefined;
    let excluded = false, conditional = false;
    if (kind === 'diagnosis' || kind === 'allergy') {
        const document = Boolean(fileName && !isDictation(fileName));
        const readings = matches.map(hit => {
            const start = hit.index, end = start + hit[0].length;
            const { by: speaker, passage, excluded } = visitSubject(source, start, end);
            const uncertain = declaresDoubt(values.certainty) || doubtfulDiagnosis(source, start, end) || /\b(?:se|qualora|da accertare)\b/iu.test(passage);
            const confirmed = document && (!speaker || /\b(?:confermat[oa]|documentat[oa])\b/iu.test(passage));
            const by = speaker ?? (document ? undefined : 'clinician');
            const attestation: Attestation = { status: uncertain ? 'to_verify' : confirmed ? 'documented' : 'reported', ...(by && { by }) };
            return { excluded, negation: visitNegation(source, start, end, values.description ?? values.substance ?? ''), attestation };
        });
        const rejected = readings.filter(row => row.excluded || row.negation === 'denied');
        const unclear = rejected.length > 0 || readings.some(row => row.negation);
        excluded = rejected.length === readings.length || values.subject === 'familiare';
        attestation = (['to_verify', 'documented'] as const).map(status => readings.find(row => row.attestation.status === status)?.attestation).find(Boolean) ?? readings[0]!.attestation;
        if (excluded || unclear) blockers.push('Controlla a chi si riferisce il passaggio.');
        for (const row of context) Object.assign(row, { family: excluded, negated: unclear });
        if (kind === 'allergy') {
            const allergy = patientAllergySchema.safeParse(values);
            if (!allergy.success || !written(values.substance) || allergy.data.severity && !written(ALLERGY_SEVERITY_LABELS[allergy.data.severity])
                || !/\ballergic?[oaie]?\b/iu.test(quote) || values.reaction && !written(values.reaction)) {
                blockers.push('Controlla sostanza, reazione e gravità nella fonte.');
            }
            return { values, reviewBlockers: blockers, askPhysician: [], excluded, attestation, conditional };
        }
    }
    const fix = ['therapy', 'observation', 'diagnosis'].includes(kind) ? 'correggi la voce o scartala' : 'scarta la voce e inseriscila dalla scheda';
    const label = (field: string) => '«' + (agentReviewFieldLabels[field] ?? field) + '»';
    const phrase = { missing: (field: string) => `Manca ${label(field)}: ${fix}.`, invalidDate: (field: string) => `Data ${label(field)} non valida: ${fix}.` };
    if (kind === 'therapy') {
        const evidence = matches.map((hit, index) => therapyEvidence(clinicalSentence(source, hit.index, hit.index + hit[0].length).passage, context[index]!.suspended, isDictation(fileName)));
        const first = evidence[0]!;
        conditional = evidence.some(row => row.conditional);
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
            || first.status && input.status && input.status !== first.status) blockers.push(STATUS_UNCLEAR);
    } else if (kind !== 'exemption') {
        values[factDateFields[kind]] ||= date ?? '';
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
    return { values, reviewBlockers: [...new Set(blockers)], askPhysician, attestation, excluded, conditional };
}
