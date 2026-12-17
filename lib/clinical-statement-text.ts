const APPLY = Reflect.apply;
const REPLACE = String.prototype.replace;
const TEST = RegExp.prototype.test;
const TRIM = String.prototype.trim;
const SLICE = String.prototype.slice;

const DATE = String.raw`(?:\d{1,2}[/.-]\d{1,2}[/.-](?:19|20)?\d{2}|(?:19|20)\d{2}-\d{2}-\d{2})`;
const YEAR_OR_DATE = String.raw`(?:${DATE}|(?:19|20)\d{2})`;
const SOURCE_NOUN = String.raw`(?:doc(?:umento)?\b\.?|referto|lettera|verbale|certificato|dimissione|ricovero|visita|allegato|file)`;
const RECORDING_VERB = String.raw`(?:documentat[oaie]|refertat[oaie]|registrat[oaie]|aggiornat[oaie]|riportat[oaie]|estratt[oaie])`;
const RECORDING_PROVENANCE = String.raw`${RECORDING_VERB}\s+(?:(?:il|in\s+data|nel|nella|in|da|dal|dalla|su|presso)\b|${YEAR_OR_DATE}\b)`;
const DATA_DEL_DOC = String.raw`data\s+(?:del(?:la)?\s+|di\s+)?${SOURCE_NOUN}`;
const EXPLICIT_SOURCE_REF = String.raw`(?:fonte\s*:|rif(?:erimento)?\.?\s*(?::|S\d|${SOURCE_NOUN})|vedi\s+(?:${SOURCE_NOUN}|S\d)|cfr\.?\s|come\s+da\s+${SOURCE_NOUN}|da\s+${SOURCE_NOUN}\b|secondo\s+(?:il\s+|la\s+)?${SOURCE_NOUN})`;
const PROVENANCE_CUE = String.raw`(?:${RECORDING_PROVENANCE}|${DATA_DEL_DOC}|${EXPLICIT_SOURCE_REF})`;
const PROVENANCE_CUE_PATTERN = new RegExp(PROVENANCE_CUE, 'iu');

const PAREN_GROUP = /\s*([([])([^)\]]+)([)\]])/gu;
const PAREN_RECORDING_DATE = new RegExp(String.raw`${RECORDING_VERB}\s+(?:(?:il|in\s+data|nel|nella|in|a)\s+)?${YEAR_OR_DATE}\b`, 'giu');
const PAREN_RECORDING_SOURCE = new RegExp(String.raw`${RECORDING_VERB}\s+(?:in|da|dal|dalla|su|presso)\s+[^,;·|]+`, 'giu');
const PAREN_EXPLICIT_SOURCE = new RegExp(String.raw`${EXPLICIT_SOURCE_REF}[^,;·|]*`, 'giu');
const SEPARATOR_CLAUSE = new RegExp(String.raw`\s*[;·|]\s*${PROVENANCE_CUE}[^;·|:,]*`, 'giu');
const DASH_CLAUSE = new RegExp(String.raw`\s+[-–—]\s+${PROVENANCE_CUE}(?:[^-–—;·|:,]|(?<=\d)-(?=\d))*`, 'giu');
const COMMA_CLAUSE = new RegExp(String.raw`\s*,\s*${PROVENANCE_CUE}[^,;·|:]*`, 'giu');
const LEADING_COLON_PROVENANCE = new RegExp(String.raw`^\s*${PROVENANCE_CUE}[^:]*:\s*`, 'iu');
const LEADING_DATE = new RegExp(String.raw`^\s*(?:(?:il|in\s+data)\s+)?${DATE}(?:[\s,;:\-–—·|]+|$)`, 'iu');
const INLINE_RECORDING = new RegExp(String.raw`\b${RECORDING_VERB}\s+(?:il\s+|in\s+data\s+|nel\s+|a\s+)?${DATE}\b`, 'giu');
const INLINE_SOURCE_DATE = new RegExp(String.raw`\b${DATA_DEL_DOC}\s*:?\s*(?:${DATE})?`, 'giu');
const TRAILING_BARE_DATE = new RegExp(String.raw`^(.*?)\s+(?:(?:il|in\s+data)\s+)?${DATE}\.?$`, 'iu');
const EMPTY_BRACKETS = /\s*(?:\(\s*\)|\[\s*\])/gu;
const PAREN_PROVENANCE_PATTERNS: readonly RegExp[] = [
    PAREN_RECORDING_DATE, PAREN_RECORDING_SOURCE, INLINE_SOURCE_DATE, PAREN_EXPLICIT_SOURCE,
];
const STRIP_PATTERNS: readonly RegExp[] = [
    SEPARATOR_CLAUSE, DASH_CLAUSE, COMMA_CLAUSE,
    LEADING_COLON_PROVENANCE, LEADING_DATE, INLINE_RECORDING, INLINE_SOURCE_DATE, EMPTY_BRACKETS,
];
const TRIM_LEADING = /^[ ;,:\-–—·|)]+/u;
const CLINICAL_DATE_PREPOSITION = /\b(?:dal|al|del|dopo|post|nel|fino)$/iu;
const WHITESPACE = /\s+/gu;
const PURE_METADATA_CLAUSE = new RegExp(String.raw`^(?:${PROVENANCE_CUE}[^,;·|]*|${DATE})(?:\s*[,;·|]\s*(?:${PROVENANCE_CUE}[^,;·|]*|${DATE}))*$`, 'iu');
const WORD = /\p{L}/u;
const HISTORICAL = /\b(?:pregress[oaie]|esit[oi]|gi[aà]\s+trattat[oaie]|trattat[oaie]\s+nel|risolt[oaie]|remot[oaie]|in\s+anamnesi|anamnestic[oaie]|guarit[oaie]|regredit[oaie]|in\s+remissione|storia\s+di|precedent[ei]|stabilizzat[oaie]|conclus[oaie]|non\s+pi[uù]\s+attiv[oaie])\b/iu;
const ACTIVE = /\b(?:in\s+corso|attiv[oaie]|scompensat[oaie]|in\s+scompenso|acut[oaie]|riacutizz\p{L}*|recidiv\p{L}*|progressi\p{L}*|instabil\p{L}*|non\s+controllat[oaie]|in\s+peggioramento|recent[ei]|nuov[oaie]\s+diagnosi|in\s+follow[- ]?up)\b/iu;
const TRAILING_EDGE = new Set([' ', ';', ',', ':', '-', '–', '—', '·', '|', '(']);
const MAX_STATEMENT_LENGTH = 2000;

function replace(value: string, pattern: RegExp, replacement = ''): string {
    return String(APPLY(REPLACE, value, [pattern, replacement]));
}

function matches(pattern: RegExp, value: string): boolean {
    return Boolean(APPLY(TEST, pattern, [value]));
}

function trimEdgePunctuation(value: string): string {
    const trimmed = replace(value, TRIM_LEADING);
    let end = trimmed.length;
    while (end > 0) {
        const current = trimmed.charAt(end - 1);
        if (TRAILING_EDGE.has(current)) { end -= 1; continue; }
        if (current === '.' && trimmed.charAt(end - 2) === '.') {
            while (trimmed.charAt(end - 1) === '.') end -= 1;
            continue;
        }
        break;
    }
    return String(APPLY(TRIM, String(APPLY(SLICE, trimmed, [0, end])), []));
}

function dropTrailingBareDate(value: string): string {
    const prefix = TRAILING_BARE_DATE.exec(value)?.[1]?.trim();
    return prefix && !matches(CLINICAL_DATE_PREPOSITION, prefix) ? trimEdgePunctuation(prefix) : value;
}

/**
 * Keeps only the clinical statement of a diagnosis, problem or summary line: document dates,
 * "documentato il", "data del documento", file names and other provenance clauses are removed.
 * Provenance belongs to evidence, citations and source markers, never to the clinical text.
 */
function cleanParenthetical(value: string): string {
    return String(APPLY(REPLACE, value, [PAREN_GROUP, (match: string, open: string, inner: string, close: string) => {
        if (!matches(PROVENANCE_CUE_PATTERN, inner)) return match;
        const cleaned = trimEdgePunctuation(PAREN_PROVENANCE_PATTERNS.reduce((current, pattern) => replace(current, pattern), inner));
        return matches(WORD, cleaned) ? ` ${open}${cleaned}${close}` : '';
    }]));
}

export function stripDocumentProvenance(value: string): string {
    const bounded = String(APPLY(SLICE, value, [0, MAX_STATEMENT_LENGTH]));
    const unwrapped = cleanParenthetical(trimEdgePunctuation(replace(bounded, WHITESPACE, ' ')));
    let text = STRIP_PATTERNS.reduce((current, pattern) => replace(current, pattern), unwrapped);
    text = dropTrailingBareDate(dropTrailingBareDate(trimEdgePunctuation(replace(text, WHITESPACE, ' '))));
    return matches(PURE_METADATA_CLAUSE, text) ? '' : text;
}

export function cleanClinicalStatement(value: string): string {
    const text = stripDocumentProvenance(value);
    return matches(WORD, text) ? text : '';
}

/** True when the text still states something clinical, not only metadata, dates or a bare reference. */
export function hasClinicalContent(value: string): boolean {
    return cleanClinicalStatement(value).length > 0;
}

/** 0 = active or acute, 1 = unstated, 2 = resolved, historical or anamnestic. */
export function clinicalRelevanceRank(value: string): 0 | 1 | 2 {
    const score = Number(matches(HISTORICAL, value)) - Number(matches(ACTIVE, value));
    return score > 0 ? 2 : score < 0 ? 0 : 1;
}
