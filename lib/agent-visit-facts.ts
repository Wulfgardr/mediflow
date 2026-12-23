import { isDictation, type Attestation } from './clinical-attestation';
import { ALLERGY_SEVERITY_LABELS, patientAllergySchema } from './patient-allergies';
import { writtenIsoDates } from './domain/documents/dossier-explicit-date';
import { therapyEvidence } from './domain/documents/therapy-evidence';
import { anyPerson, expired, clinicalFactContext, clinicalSentence, contextHeading, contextReview, hasNegation, isHistoricalTherapy, negationCues, minorDenials, sentencesAround, spokenContext, spokenDenial, spokenLines, visitNegation, visitSubject } from './domain/documents/clinical-context-lexicon';
import { dossierFactBlockers, dossierServiceItems, doubtfulDiagnosis } from './domain/documents/dossier-import';
import { declaresDoubt, dossierServiceItemCategory, preparedTokens, verifyPreparedFields } from './domain/documents/dossier-prepared';
import { catalogObservationCode } from './domain/documents/dossier-sections';
import { SERVICE_PRESCRIPTION_CATEGORIES } from './prescription-domain';
import { agentReviewFieldLabels } from './agent-visit-review-labels';

type Kind = 'allergy' | 'therapy' | 'diagnosis' | 'observation' | 'exemption' | 'service_prescription';
const STATUS_UNCLEAR = 'Verifica lo stato della terapia nella fonte.', UNHEARD = 'Il passaggio citato non si trova nella trascrizione: controlla a chi si riferisce.';
const following = (source: string, end: number) => source.slice(end, end + 160).match(/^\s*[^.!?\n]*[.!?]?/u)![0];
const heardDoubts = { subject: ['Nel dettato', 'Controlla a chi si riferisce.'], negation: ['Nel dettato c’è una negazione', 'Controlla se riguarda questa voce.'] } as const;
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
const dictated = (value: string) => comparable(value.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\P{ASCII}/gu, sign => rewritten[sign] ?? sign)).replace(/\r\n?/gu, '\n').replace(/[^\S\n]+/gu, ' ').replace(/ ?\n ?/gu, '\n').replace(/\.{2,}/gu, '…').replace(/(?<!\p{L})(prof|ing|avv|dott|dr|sigg?|n)\. /giu, '$1 ');

type Contexts = Map<string, { subject: ReturnType<typeof visitSubject>; context: ReturnType<typeof clinicalFactContext> }>;
export function prepareTranscript(transcripts: string[]) {
    const said = spokenLines(dictated(transcripts.join('\n\n')));
    const cache = new Map<string, string[]>(), contexts: Contexts = new Map();
    return (quote: string, voice: string) => {
        if (!said) return;
        const key = JSON.stringify([quote, voice]);
        if (!cache.has(key)) {
            const remove = minorDenials(voice);
            const passages = new Set<string>();
            let reach = 0, title = '';
            for (const { index, 0: hit } of literalQuote(said, quote)) {
                const end = index + hit.length;
                if (end <= reach) continue;
                const sentence = sentencesAround(said, index, end);
                const above = title + ':\n' + said.slice(reach, sentence.start);
                reach = sentence.end;
                const phrase = said.slice(sentence.start, reach);
                title = contextHeading(above + phrase, above.length, true);
                const span = phrase.length > 2000 ? remove(phrase) : phrase;
                passages.add(title + ':\n' + (span.length > 4000 && !span.replaceAll(hit, '').match(/[\p{L}\p{N}]/u) ? hit : span) + following(said, reach));
            }
            cache.set(key, [...passages]);
        }
        return { passages: cache.get(key)!, contexts };
    };
}

const normalized = (value: string) => comparable(value).replace(/\s+/gu, ' ').trim().toLocaleLowerCase('it-IT');

const labelledDate = /\bdata(?:\s+(?:(?:del|della|di)\s+)?(?:prescrizione|visita|prelievo|referto|esame|emissione|dimissione|documento|accettazione|refertazione))?\s*[:.]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{4})\b/giu;

function documentDate(text: string): string | undefined {
    const dates = new Set([...text.replace(/\s+/gu, ' ').matchAll(labelledDate)].map(([, raw = '']) => raw.replace(/^(\d+)[./-](\d+)[./-](\d{4})$/u,
        (_, day: string, month: string, year: string) => [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-'))).filter(date => new Date(date).toJSON()?.startsWith(date)));
    return dates.size === 1 ? dates.values().next().value : undefined;
}

export function reviewAgentFact(kind: Kind, input: Record<string, string>, pdfText: string, literal: string, fileName = '', transcripts: string[] | ReturnType<typeof prepareTranscript> = []) {
    const source = comparable(pdfText), date = documentDate(source), note = isDictation(fileName);
    const original = comparable(literal);
    if (note && !literalQuote(source, original).length) return null;
    const [body = '', quotes] = source.split(/Passi del dettato per i fatti strutturati:\s*/u);
    const paper = [spokenLines(body.replace(/^(?:Codice fiscale paziente: [^\n]*\n)?Data visita: [^\n]*\n+/iu, '')), quotes?.replaceAll('\n', '\n\n')].join('\n\n').replace(/\.{2,}/gu, '…');
    const written = readAgentFact(kind, input, note ? paper : source, note ? original.replace(/\.{2,}/gu, '…') : original, fileName, date);
    if (!written) return null;
    const quote = dictated(literal);
    const values = Object.fromEntries(Object.entries(input).map(([field, value]) => [field, dictated(value)]));
    const prepared = (Array.isArray(transcripts) ? prepareTranscript(transcripts) : transcripts)(quote, [quote, ...Object.values(values)].join(' ').toLowerCase());
    const heard = prepared?.passages.map(passage => readAgentFact(kind, values, passage, quote, 'trascrizione-visita.pdf', date, prepared.contexts)) ?? [];
    const { reviewBlockers: rules, doubts, attestation } = written;
    let statusMessage = written.statusMessage;
    if (note && prepared?.passages.length === 0) (['allergy', 'exemption'].includes(kind) ? doubts : rules).push(UNHEARD);
    for (const fact of heard) {
        if (!fact) { rules.push(UNHEARD); continue; }
        const { status } = written.values, spoken = fact.values.status;
        if (fact.statusMessage || status && (fact.conditional || spoken && spoken !== status)) statusMessage = `Nel dettato: «${fact.shown}» ${STATUS_UNCLEAR}`;
        doubts.push(...fact.doubts);
        rules.push(...fact.reviewBlockers.filter(rule => !rules.includes(rule)).map(rule => `Nel dettato: «${fact.shown}» ${rule}`));
    }
    const distinct = new Map(doubts.reverse().sort((a, b) => Number(b.includes(' / ')) - Number(a.includes(' / ')))
        .map(message => [message.slice(message.indexOf('«')).replace(/ \/ |\s+/gu, ' ').replace(/[.!?]»/u, '»'), message]));
    return { ...written, statusMessage, askPhysician: statusMessage ? ['status'] : written.askPhysician, reviewBlockers: [...new Set([...distinct.values(), ...rules])], attribution: note && doubts.length > 0 && !rules.length && ['therapy', 'diagnosis', 'allergy', 'exemption'].includes(kind) && (written.denied || heard.some(row => row?.denied) ? 'È confermata' : 'È del paziente'),
        excluded: written.excluded || heard.length > 0 && heard.every(row => row?.excluded),
        attestation: heard.find(row => row?.attestation?.status === 'to_verify')?.attestation ?? attestation };
}

function excerpt(text: string, hit: string, family: boolean) {
    if (text.length <= 240) return text;
    const at = text.indexOf(hit.replaceAll('\t', ' / ')), cue = (family ? anyPerson.exec(text) : negationCues(text).next().value)?.index ?? at;
    const left = Math.min(at, cue), right = Math.max(at + hit.length, cue + 20);
    const from = text.lastIndexOf(' ', Math.max(0, left - 65)) + 1, to = text.indexOf(' ', right + 65);
    const passage = right - left > 220 ? text.slice(from, left + 50).replace(/ \S*$/u, '') + ' … ' + text.slice(text.indexOf(' ', Math.max(left, Math.max(cue, at) - 50)) + 1, to < 0 ? undefined : to)
        : text.slice(from, to < 0 ? undefined : to);
    return (from ? '… ' : '') + passage + (to < 0 ? '' : ' …');
}

function readAgentFact(kind: Kind, input: Record<string, string>, source: string, quote: string, fileName: string, date: string | undefined, contexts?: Contexts) {
    const matches = literalQuote(source, quote).slice(0, contexts ? 1 : undefined);
    const [match] = matches;
    if (!match) return null;
    const values = { ...input };
    const literal = normalized(quote), written = (value: string | undefined) => Boolean(value && literal.includes(normalized(value)));
    const missing = (...fields: (string | undefined)[]) => !fields.filter(Boolean).every(written);
    const note = isDictation(fileName), document = Boolean(fileName && !note);
    const voice = [quote, ...Object.values(input)].join(' ').toLowerCase();
    const blockers: string[] = [], doubts: string[] = [];
    let shown = '', conditional = false, statusMessage = '';
    const readings = matches.map(({ index: start, 0: hit }) => {
        const end = start + hit.length, span = sentencesAround(source, start, end);
        const sentence = source.slice(span.start, span.end).trim(), title = contextHeading(source, span.start, kind === 'exemption');
        const prefix = !sentence.startsWith(title) && [anyPerson.test(title), spokenDenial.test(title), hasNegation(title)].some(Boolean) ? title + ': ' : '';
        const next = following(source, span.end), after = fileName === 'nota-visita.pdf' && next.includes('\n') ? '' : next.trimStart();
        const key = kind + span.start + ':' + span.end + ':' + source;
        const analysis = contexts?.get(key) ?? { subject: visitSubject(source, start, end), context: clinicalFactContext(kind, values, source, start, end) };
        contexts?.set(key, analysis);
        const context = { ...analysis.context }, { by: speaker, passage, excluded } = analysis.subject;
        const name = [values.description, values.substance, values.drugName, values.code].find(Boolean) ?? '';
        const { family, negation, doubt, withdrawn, changed: revision } = note
            ? spokenContext(prefix + source.slice(span.start, start).replaceAll('\t', ' '), hit.replaceAll('\t', ' '), source.slice(end, span.end).replaceAll('\t', ' '), after, voice, name)
            : { family: excluded, negation: visitNegation(source, start, end, name), doubt: undefined, withdrawn: false, changed: false };
        const phrase = (source.slice(span.start, span.end) + (withdrawn ? next : '')).trim().replace(/[\t\n]+/gu, ' / ');
        const changed = note && kind === 'therapy' && (revision || context.suspended && [hit, sentence].some(part => therapyEvidence(part, false).status === 'active'));
        shown = excerpt([prefix.trim(), phrase].filter(Boolean).join(' / '), hit, family);
        if (kind === 'exemption' && (note ? expired(sentence.split(/[,;\t\n]/u).find(part => part.includes(hit)) ?? sentence) : /\bscadut[oaie]\b/iu.test(sentence))) blockers.push('Verifica la scadenza.');
        if (changed) { statusMessage = `Nel dettato: «${shown}» ${STATUS_UNCLEAR}`; context.suspended = false; }
        const check = withdrawn && !changed ? 'negation' : doubt;
        if (check && !blockers.includes('Verifica la scadenza.') && !(changed && !family && !negation)) {
            const [intro, rule] = heardDoubts[check];
            doubts.push(`${fileName === 'nota-visita.pdf' ? 'Nella nota' : intro}: «${shown}» ${rule}`);
        }
        if (note || kind === 'diagnosis') context.family = context.negated = false;
        const uncertain = [declaresDoubt(values.certainty), doubtfulDiagnosis(source, start, end), /\b(?:se|qualora|da accertare)\b/iu.test(passage)].some(Boolean);
        const confirmed = document && (!speaker || /\b(?:confermat[oa]|documentat[oa])\b/iu.test(passage));
        const by = speaker ?? (document ? undefined : 'clinician');
        const attestation: Attestation = { status: uncertain ? 'to_verify' : confirmed ? 'documented' : 'reported', ...(by && { by }) };
        return { family, negation, context, attestation, check };
    });
    const context = readings.map(row => row.context), denied = readings.some(row => row.check === 'negation');
    let attestation: Attestation | undefined, excluded = false;
    if (kind === 'diagnosis' || kind === 'allergy') {
        excluded = readings.every(row => row.family || row.negation === 'denied') || values.subject === 'familiare';
        attestation = (['to_verify', 'documented'] as const).map(status => readings.find(row => row.attestation.status === status)?.attestation).find(Boolean) ?? readings[0]!.attestation;
        if (!note && readings.some(row => row.family || row.negation)) blockers.push('Controlla a chi si riferisce il passaggio.');
        if (kind === 'allergy') {
            const allergy = patientAllergySchema.safeParse(values);
            const severity = allergy.data?.severity;
            if (!allergy.success || !/\ballerg(?:i[ae]|ic[oaie])\b/iu.test(quote) || missing(values.substance, values.reaction, severity && ALLERGY_SEVERITY_LABELS[severity])) blockers.push('Controlla sostanza, reazione e gravità nella fonte.');
            return { values, doubts, denied, shown, statusMessage, reviewBlockers: blockers, askPhysician: [], excluded, attestation, conditional };
        }
    }
    const fix = ['therapy', 'observation', 'diagnosis'].includes(kind) ? 'correggi la voce o scartala' : 'scarta la voce e inseriscila dalla scheda';
    const label = (field: string) => '«' + (agentReviewFieldLabels[field] ?? field) + '»';
    const phrase = { missing: (field: string) => `Manca ${label(field)}: ${fix}.`, invalidDate: (field: string) => `Data ${label(field)} non valida: ${fix}.` };
    if (kind === 'therapy') {
        const evidence = matches.map((hit, index) => therapyEvidence(clinicalSentence(source, hit.index, hit.index + hit[0].length).passage, context[index]!.suspended, isDictation(fileName)));
        const first = evidence[0]!;
        conditional = evidence.some(row => row.conditional);
        for (const field of ['documentedSuspension', 'startDate', 'reportedOn', 'reportSource']) delete values[field];
        const start = /\b(?:dal|iniziat\w* il)\s+(\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{4})\b/iu.exec(quote);
        if (start && input.startDate && writtenIsoDates(start[1]!).has(input.startDate)) values.startDate = input.startDate;
        values.status = first.status || (!first.conditional && values.startDate && input.status === 'active' && !/\bprescri\w*/iu.test(quote) ? 'active' : '');
        if (first.status === 'suspended') values.documentedSuspension = 'true';
        else if (date) Object.assign(values, { reportedOn: date, reportSource: first.reportSource });
        if (evidence.some(row => row.status !== first.status || row.reportSource !== first.reportSource)
            || first.status && input.status && input.status !== first.status) blockers.push(STATUS_UNCLEAR);
    } else if (kind !== 'exemption') values[factDateFields[kind]] ||= date ?? '';

    const { serviceName = '', items = '' } = values;
    if (kind === 'service_prescription') {
        values.category ||= dossierServiceItemCategory(serviceName);
        if (!SERVICE_PRESCRIPTION_CATEGORIES.some(category => category === values.category)) blockers.push('Controlla la categoria della prestazione.');
        if (dossierServiceItems(items).some(line => !written(line))) blockers.push('Voci della prestazione da verificare sulla fonte.');
        if (missing(values.clinicalQuestion, values.priority)) blockers.push('Controlla quesito e priorità della prestazione sulla fonte.');
    }
    const codes = [values.code, values.system];
    if (kind === 'diagnosis' && codes.some(Boolean) && !codes.every(written)) blockers.push('Codice della diagnosi da verificare sulla fonte.');
    if (kind === 'observation') {
        const { display = '', unit = '', value = '' } = values, coded = catalogObservationCode(display, unit, value);
        if (coded && (['code', 'unitCode'] as const).every(key => !values[key] || values[key] === coded[key])) Object.assign(values, { code: coded.code, unitCode: coded.unitCode });
        else if (!values.unitCode || !written(values.code) || (coded && values.code !== coded.code)) blockers.push('Codice dell’osservazione da verificare sulla fonte.');
        if (missing(values.refLow, values.refHigh, values.refText)) blockers.push('Intervallo di riferimento da verificare sulla fonte.');
    }
    if (kind === 'exemption') {
        values.code = (values.code ?? '').toUpperCase();
        if (!/^[A-Z0-9]{2,8}(?:\.[A-Z0-9]{1,8}){0,2}$/u.test(values.code) || !/\besen(?:zione|zioni|te)\b/iu.test(quote) || !written(values.code)) blockers.push('Codice di esenzione da verificare sulla fonte.');
    }
    const body = note && kind === 'service_prescription' ? minorDenials(voice)(source, match.index) : source;
    const citation = { body, start: match.index, end: match.index + match[0].length, date, context: context[0]! };
    const verified = kind === 'service_prescription'
        ? verifyPreparedFields(kind, { ...values, serviceName: comparable(serviceName), items: comparable(items) }, [], { ...citation, date: date ?? null })
        : verifyPreparedFields(kind, values, preparedTokens(match[0]).map(token => token.text), kind === 'diagnosis' ? citation : undefined);

    if (verified.check !== 'ok' && !(note && verified.check === 'subject_conflict') || verified.drop.length || values.subject && values.subject !== 'paziente') {
        blockers.push(`Valori o persona diversi dal passaggio citato: ${fix}.`);
    }
    if (kind === 'therapy') {
        if (note && missing(values.dosage) && values.dosage !== 'non indicata nel documento') blockers.push('Controlla la dose nella fonte.');
        if (/\bal bisogno\b/iu.test(quote) && !/\bal bisogno\b/iu.test(values.dosage ?? '')) values.dosage = [values.dosage, 'al bisogno'].filter(Boolean).join(' ');
        values.dosage ||= 'non indicata nel documento';
    }
    const askPhysician = kind === 'therapy' && (!values.status || blockers.includes(STATUS_UNCLEAR)) ? ['status'] : [];
    for (const evidence of context) {
        const contextualValues = { ...values, ...(kind === 'diagnosis' && values.code ? { documentCode: values.code, documentSystem: values.system, codeSelection: 'document' } : {}), contextReview: contextReview(evidence, kind === 'therapy' && isHistoricalTherapy(values.status)) };
        blockers.push(...dossierFactBlockers({ factId: '', kind, values: contextualValues, negated: evidence.negated, origin: 'prepared', evidence: null, decision: 'pending' }, { askPhysician: kind === 'therapy' && (date || values.documentedSuspension) ? [...askPhysician, 'startDate'] : askPhysician, phrase }));
    }
    return { values, doubts, denied, shown, statusMessage, reviewBlockers: [...new Set(blockers)], askPhysician, attestation, excluded, conditional };
}
