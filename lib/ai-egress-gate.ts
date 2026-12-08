import { birthDateDays, birthDateMentions } from './redaction-date-offsets';
import { isValidItalianTaxCode } from './patient-identity';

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

// ADR 0033 and ADR 0077 require a promoted neural redaction lane before any
// narrative clinical payload can leave the device. OpenMed is benchmark-only,
// so this gate intentionally remains closed even after Layer 1 redaction.
export function isEgressGateOpen(): false {
    return false;
}

const ITALIAN_TAX_CODE_REGEX = /(?<![\p{L}\p{N}])[A-Z]{6}[0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{3}[A-Z](?![\p{L}\p{N}])/giu;
const NRE_REGION_CODES = new Set([
    '010', '020', '030', '041', '042', '050', '060', '070', '080', '090',
    '100', '110', '120', '130', '140', '150', '160', '170', '180', '190', '200',
]);
const NRE_REGEX = /\b\d{3}[A-Z0-9]{2}\d{10}\b/gi;
const ITALIAN_TEAM_REGEX = /\b80380\d{15}\b/g;
// Etichette disgiunte dal separatore e quantificatori limitati stile RFC:
// il punto dentro la classe del dominio rendeva ambiguo lo split e apriva a
// backtracking superlineare su input avversariali lunghi.
const EMAIL_REGEX = /\b[A-Z0-9._%+-]{1,64}@(?:[A-Z0-9-]{1,63}\.){1,8}[A-Z]{2,24}\b/gi;
// Il nosologico non ha un formato nazionale affidabile: si redige solo quando
// e' etichettato nel testo; i numeri nudi restano compito del layer 2 neurale.
const NOSOLOGICO_REGEX = /\b(?:n(?:\.|r\.?|umero)?\s+)?nosologico\s*(?:n(?:\.|r\.?|umero)?)?\s*:?\s*\d{5,12}\b/gi;
const PHONE_REGEX = /(?<![\w+])(?:(?:\+|00)39[\s.-]?)?(?:0\d{1,4}|3\d{2})[\s.-]?\d{3,4}[\s.-]?\d{3,4}(?!\w)/g;
const DATE_REGEX = /\b(?:0[1-9]|[12]\d|3[01])[/.\-](?:0[1-9]|1[0-2])[/.\-](?:19|20)\d{2}\b/g;
const YEAR_FIRST_DATE_REGEX = /(?<!\d)(?:19|20)\d{2}([/.-])(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?!\d)/g;

export const isValidItalianTaxCodeChecksum = isValidItalianTaxCode;

type IdentifierMatch = { start: number; end: number; entity: string };

export function egressIdentifierSpans(input: Pick<EvaluateEgressInput, 'text' | 'knownIdentifiers'>): IdentifierMatch[] {
    const matches: IdentifierMatch[] = [];
    const redact = (entity: string, pattern: RegExp, predicate?: (value: string) => boolean) => {
        for (const match of input.text.matchAll(pattern)) {
            if (!predicate || predicate(match[0])) matches.push({ start: match.index, end: match.index + match[0].length, entity });
        }
    };

    redact('patient_identifier', /\b(?:STP|ENI)\d{13}\b/gi);
    for (const value of input.knownIdentifiers?.identifiers ?? []) redactKnownValue('patient_identifier', value, redact);
    redact('team', ITALIAN_TEAM_REGEX);
    redact('nre', NRE_REGEX, (value) => NRE_REGION_CODES.has(value.slice(0, 3)));
    redact('nosologico', NOSOLOGICO_REGEX);
    redact('codice_fiscale', ITALIAN_TAX_CODE_REGEX, isValidItalianTaxCodeChecksum);
    // A checksum failure is common in OCR, but it is still an identifier-shaped
    // value. Redact it conservatively rather than letting it cross the boundary.
    redact('codice_fiscale_candidate', ITALIAN_TAX_CODE_REGEX);
    redact('email', EMAIL_REGEX);
    redact('phone', PHONE_REGEX);
    redact('birth_date', DATE_REGEX);
    redact('birth_date', YEAR_FIRST_DATE_REGEX);

    for (const match of birthDateMentions(input.text, birthDateDays(input.knownIdentifiers?.birthDates))) {
        matches.push({ start: match.index, end: match.index + match[0].length, entity: 'birth_date' });
    }
    for (const date of input.knownIdentifiers?.birthDates ?? []) {
        redactKnownValue('birth_date', date, redact);
    }
    for (const name of input.knownIdentifiers?.names ?? []) {
        redactKnownValue('known_name', name, redact);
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
        const tokens = tokensByEntity.get(entity) ?? new Map<string, string>();
        if (!tokensByEntity.has(entity)) tokensByEntity.set(entity, tokens);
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

function redactKnownValue(
    entity: string,
    value: string,
    redact: (entity: string, pattern: RegExp, predicate?: (value: string) => boolean) => void,
): void {
    const trimmed = value.trim();
    if (!trimmed) return;
    const words = trimmed.split(/[\s,.\-\p{Cf}]+/u).filter(Boolean).map(escapeRegExp);
    if (!words.length) return;
    redact(entity, new RegExp(`(?<![\\p{L}\\p{N}])${words.join(KNOWN_VALUE_SEPARATOR)}(?![\\p{L}\\p{N}])`, 'giu'));
}

const KNOWN_VALUE_SEPARATOR = '[\\s,.\\-\\p{Cf}]{1,3}';

function tokenLabel(entity: string): string {
    return {
        birth_date: 'DATA_NASCITA',
        codice_fiscale: 'CF',
        codice_fiscale_candidate: 'CF_CANDIDATO',
        email: 'EMAIL',
        known_name: 'PERSONA',
        nosologico: 'NOSOLOGICO',
        nre: 'NRE',
        phone: 'TELEFONO',
        team: 'TEAM',
    }[entity] ?? entity.toUpperCase();
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
