import { birthDateDays, birthDateMentions } from './redaction-date-offsets';
import { isValidItalianTaxCode } from './patient-identity';
import { documentFileName, localIdentifierSpans, normalizeForIdentifierScan, taxCodeCandidateSpans } from './redaction-identifier-spans';
import type { RedactionEntityType } from './redaction-contracts';

export type EgressGateStatus = 'allowed' | 'closed_pending_redaction_lane' | 'blocked_residual_entities';

export type EgressEntityCounts = Record<string, number>;

export interface EgressGateResult {
    status: EgressGateStatus;
    redactedText?: string;
    entityCounts: EgressEntityCounts;
    rehydrationMap?: Map<string, string>;
}

export interface EvaluateEgressInput {
    text: string;
    lane: string;
    knownIdentifiers?: {
        names?: readonly string[];
        birthDates?: readonly string[];
        identifiers?: readonly string[];
    };
}

/** ADR 0033 e ADR 0077: nessun payload clinico narrativo lascia il dispositivo finche la lane neurale non e promossa. */
export function isEgressGateOpen(): false {
    return false;
}

const NRE_REGION_CODES = new Set([
    '010', '020', '030', '041', '042', '050', '060', '070', '080', '090',
    '100', '110', '120', '130', '140', '150', '160', '170', '180', '190', '200',
]);
const NRE_REGEX = /\b\d{3}[A-Z0-9]{2}\d{10}\b/gi;
const ITALIAN_TEAM_REGEX = /\b80380\d{15}\b/g;
const STP_ENI_REGEX = /\b(?:STP|ENI)\s?\d{13}\b/gi;
const EMAIL_REGEX = /\b[A-Z0-9._%+-]{1,64}@(?:[A-Z0-9-]{1,63}\.){1,8}[A-Z]{2,24}\b/gi;
const NOSOLOGICO_REGEX = /\b(?:n(?:\.|r\.?|umero)?\s+)?nosologico\s*(?:n(?:\.|r\.?|umero)?)?\s*:?\s*\d{5,12}\b/gi;
const PHONE_REGEX = /(?<![\w+])(?:(?:\+|00)39[\s.-]?)?(?:0\d{1,4}|3\d{2})[\s.-]?\d{3,4}[\s.-]?\d{3,4}(?!\w)/g;
const CLINICAL_CODE_PREFIX = /\b(?:AIC|cod(?:ice)?(?:\s+(?:referto|esenzione|fiscale|prestazione|catalogo))?|referto|lotto|campione|provetta|accettazione|nre|ricetta|protocollo|iso|loinc|atc|snomed)\s*[:.#-]?\s*$/iu;
const INTERNATIONAL_PHONE_REGEX = /(?<![\w+])(?:\+|00)(?!39)\d{1,3}[\s.-]?(?:\(0\)[\s.-]?)?\d{1,4}(?:[\s.-]?\d{2,4}){2,4}(?!\w)/g;
const DATE_REGEX = /\b(?:0[1-9]|[12]\d|3[01])\s*[/.\-]\s*(?:0[1-9]|1[0-2])\s*[/.\-]\s*(?:19|20)\d{2}\b/g;
const YEAR_FIRST_DATE_REGEX = /(?<!\d)(?:19|20)\d{2}([/.-])(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?!\d)/g;
const LOCAL_ENTITY_MAP: Readonly<Record<RedactionEntityType, string>> = {
    person: 'known_name', organization: 'organization', address: 'address', date: 'birth_date',
    email: 'email', phone: 'phone', tax_id: 'codice_fiscale_candidate', identifier: 'document_name', other: 'patient_identifier',
};
const KNOWN_VALUE_SEPARATOR = '[\\s,.\\-\'’\\p{Cf}]{0,3}';
const ACCENT_CLASSES: Readonly<Record<string, string>> = {
    a: '[aàáâãä]', e: '[eèéêë]', i: '[iìíîï]', o: '[oòóôõö]', u: '[uùúûü]', c: '[cç]', n: '[nñ]',
};

export const isValidItalianTaxCodeChecksum = isValidItalianTaxCode;

type IdentifierMatch = { start: number; end: number; entity: string };

export function egressIdentifierSpans(input: Pick<EvaluateEgressInput, 'text' | 'knownIdentifiers'>): IdentifierMatch[] {
    const view = normalizeForIdentifierScan(input.text);
    const scanText = view.text;
    const matches: IdentifierMatch[] = [];
    const redact = (entity: string, pattern: RegExp, predicate: (value: string, start: number, end: number) => boolean = () => true) => {
        for (const match of scanText.matchAll(pattern)) {
            const start = match.index, end = start + match[0].length;
            if (predicate(match[0], start, end)) {
                const mapped = view.mapSpan(start, end);
                matches.push({ start: mapped.start, end: mapped.end, entity });
            }
        }
    };
    const uncovered = (entity: string, start: number, end: number) => {
        const mapped = view.mapSpan(start, end);
        return !matches.some((match) => match.entity === entity && mapped.start < match.end && match.start < mapped.end);
    };

    redact('patient_identifier', STP_ENI_REGEX);
    for (const value of input.knownIdentifiers?.identifiers ?? []) redactKnownValue('patient_identifier', value, redact, uncovered);
    redact('team', ITALIAN_TEAM_REGEX);
    redact('nre', NRE_REGEX, (value) => NRE_REGION_CODES.has(value.slice(0, 3)));
    redact('nosologico', NOSOLOGICO_REGEX);
    for (const { start, end, compact } of taxCodeCandidateSpans(input.text, view)) {
        matches.push({ start, end, entity: isValidItalianTaxCodeChecksum(compact) ? 'codice_fiscale' : 'codice_fiscale_candidate' });
    }
    redact('email', EMAIL_REGEX);
    const notClinicalCode = (_value: string, start: number) => !CLINICAL_CODE_PREFIX.test(scanText.slice(Math.max(0, start - 36), start));
    redact('phone', PHONE_REGEX, notClinicalCode);
    redact('phone', INTERNATIONAL_PHONE_REGEX, notClinicalCode);
    redact('document_name', documentFileName);
    redact('birth_date', DATE_REGEX);
    redact('birth_date', YEAR_FIRST_DATE_REGEX);

    for (const match of birthDateMentions(scanText, birthDateDays(input.knownIdentifiers?.birthDates))) {
        const mapped = view.mapSpan(match.index, match.index + match[0].length);
        matches.push({ start: mapped.start, end: mapped.end, entity: 'birth_date' });
    }
    for (const date of input.knownIdentifiers?.birthDates ?? []) {
        redactKnownValue('birth_date', date, redact, uncovered);
    }
    for (const name of input.knownIdentifiers?.names ?? []) {
        redactKnownValue('known_name', name, redact, uncovered);
    }
    for (const span of localIdentifierSpans(input.text, view)) {
        if (matches.some((match) => span.start < match.end && match.start < span.end)) continue;
        matches.push({ start: span.start, end: span.end, entity: LOCAL_ENTITY_MAP[span.type] });
    }

    const spans: IdentifierMatch[] = [];
    for (const match of matches.sort((a, b) => a.start - b.start || b.end - a.end)) {
        const previous = spans.at(-1);
        if (!previous || match.start >= previous.end) spans.push(match);
        else if (match.end > previous.end) {
            previous.end = match.end;
            previous.entity = 'patient_identifier';
        }
    }
    return spans;
}

export function evaluateEgress(input: EvaluateEgressInput): EgressGateResult {
    const entityCounts: EgressEntityCounts = {};
    const rehydrationMap = new Map<string, string>();
    const tokensByEntity = new Map<string, Map<string, string>>();
    let redactedText = '', cursor = 0;
    for (const { start, end, entity } of egressIdentifierSpans(input)) {
        const value = input.text.slice(start, end);
        let tokens = tokensByEntity.get(entity);
        if (!tokens) {
            tokens = new Map<string, string>();
            tokensByEntity.set(entity, tokens);
        }
        let token = tokens.get(value);
        if (!token) {
            token = `{{${tokenLabel(entity)}_${tokens.size + 1}}}`;
            tokens.set(value, token);
            rehydrationMap.set(token, value);
        }
        entityCounts[entity] = (entityCounts[entity] ?? 0) + 1;
        redactedText += input.text.slice(cursor, start) + token;
        cursor = end;
    }
    redactedText += input.text.slice(cursor);
    return {
        status: 'closed_pending_redaction_lane',
        redactedText,
        entityCounts,
        rehydrationMap,
    };
}

export function rehydrate(text: string, rehydrationMap: ReadonlyMap<string, string>): string {
    return text.replace(/\{\{[A-Z_]+_[0-9]+\}\}/gu, token => rehydrationMap.get(token) ?? token);
}

/**
 * Un valore noto (nome, data, identificativo) viene cercato parola per parola, tollerando separatori,
 * apostrofi dritti o tipografici e accenti scritti o omessi; un nome di piu parole vale anche invertito.
 */
function redactKnownValue(
    entity: string,
    value: string,
    redact: (entity: string, pattern: RegExp, predicate?: (value: string, start: number, end: number) => boolean) => void,
    uncovered: (entity: string, start: number, end: number) => boolean,
): void {
    const tokens = value.split(/[\s,]+/u).filter(Boolean)
        .map((token) => token.split(/[.\-'’\p{Cf}]+/u).filter(Boolean).map(foldWord).join(KNOWN_VALUE_SEPARATOR))
        .filter(Boolean);
    if (!tokens.length) return;
    const pattern = (order: readonly string[]) => new RegExp(`(?<![\\p{L}\\p{N}])${order.join(KNOWN_VALUE_SEPARATOR)}(?![\\p{L}\\p{N}])`, 'giu');
    redact(entity, pattern(tokens));
    if (tokens.length > 1 && entity === 'known_name') {
        redact(entity, pattern([...tokens].reverse()), (_value, start, end) => uncovered(entity, start, end));
    }
}

function foldWord(word: string): string {
    return Array.from(word.normalize('NFD')).flatMap((character) => {
        if (/\p{M}/u.test(character)) return [];
        const accentClass = ACCENT_CLASSES[character.toLowerCase()];
        return [accentClass ? `${accentClass}\\p{M}?` : escapeRegExp(character)];
    }).join('');
}

function tokenLabel(entity: string): string {
    return {
        address: 'INDIRIZZO',
        birth_date: 'DATA_NASCITA',
        codice_fiscale: 'CF',
        codice_fiscale_candidate: 'CF_CANDIDATO',
        document_name: 'DOCUMENTO',
        email: 'EMAIL',
        known_name: 'PERSONA',
        nosologico: 'NOSOLOGICO',
        nre: 'NRE',
        organization: 'STRUTTURA',
        phone: 'TELEFONO',
        team: 'TEAM',
    }[entity] ?? entity.toUpperCase();
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
