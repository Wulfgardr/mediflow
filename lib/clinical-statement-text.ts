const APPLY = Reflect.apply;
const REPLACE = String.prototype.replace;
const TEST = RegExp.prototype.test;
const TRIM = String.prototype.trim;

const DATE = String.raw`(?:\d{1,2}[/.-]\d{1,2}[/.-](?:19|20)?\d{2}|(?:19|20)\d{2}-\d{2}-\d{2})`;
const SOURCE_NOUN = String.raw`(?:doc(?:umento)?\b\.?|referto|lettera|verbale|certificato|dimissione|ricovero|visita|allegato|file)`;
const RECORDING_VERB = String.raw`(?:documentat[oaie]|refertat[oaie]|registrat[oaie]|aggiornat[oaie]|riportat[oaie]|estratt[oaie])`;
const CLAUSE = String.raw`(?:${RECORDING_VERB}\b|data\s+(?:del(?:la)?\s+|di\s+)?${SOURCE_NOUN}|${SOURCE_NOUN}\s+(?:del|n\.?|nr\.?)\s|fonte\s*(?::|S\d|${SOURCE_NOUN})|rif(?:erimento)?\.?\s*(?::|S\d|${SOURCE_NOUN})|vedi\s+(?:${SOURCE_NOUN}|S\d)|cfr\.?\s|come\s+da\s+${SOURCE_NOUN}|da\s+${SOURCE_NOUN}\b|secondo\s+(?:il\s+|la\s+)?${SOURCE_NOUN}|in\s+data\s+${DATE}|(?:il\s+|del\s+)?${DATE})`;
const PARENTHETICAL = new RegExp(String.raw`\s*[([]\s*${CLAUSE}[^)\]]*[)\]]`, 'giu');
const SEMICOLON_CLAUSE = new RegExp(String.raw`\s*[;·|]\s*${CLAUSE}[^;·|:,]*`, 'giu');
const DASH_CLAUSE = new RegExp(String.raw`\s+[-–—]\s+${CLAUSE}(?:[^-–—;:,]|(?<=\d)-(?=\d))*`, 'giu');
const COMMA_CLAUSE = new RegExp(String.raw`\s*,\s*${CLAUSE}[^,;:]*`, 'giu');
const LEADING_CLAUSE = new RegExp(String.raw`^\s*${CLAUSE}[^;,.:]*[;,.:]\s*`, 'iu');
const INLINE_RECORDING = new RegExp(String.raw`\b${RECORDING_VERB}\s+(?:il\s+|in\s+data\s+|nel\s+|a\s+)?${DATE}\b`, 'giu');
const INLINE_SOURCE_DATE = new RegExp(String.raw`\bdata\s+(?:del(?:la)?\s+|di\s+)?${SOURCE_NOUN}\s*:?\s*(?:${DATE})?`, 'giu');
const TRAILING_DATE = new RegExp(String.raw`[\s,;:(\-–—]*\b(?:il\s+|in\s+data\s+|del\s+|dal\s+|al\s+)?${DATE}\)?\.?\s*$`, 'iu');
const EMPTY_BRACKETS = /\s*(?:\(\s*\)|\[\s*\])/gu;
const EDGE_PUNCTUATION = /^[\s;,:\-–—·|)]+|[\s;,:\-–—·|(]+$|\.{2,}$/gu;
const WHITESPACE = /\s+/gu;
const CLAUSE_ONLY = new RegExp(String.raw`^${CLAUSE}`, 'iu');
const WORD = /\p{L}/u;
const HISTORICAL = /\b(?:pregress[oaie]|esit[oi]|gi[aà]\s+trattat[oaie]|trattat[oaie]\s+nel|risolt[oaie]|remot[oaie]|in\s+anamnesi|anamnestic[oaie]|guarit[oaie]|regredit[oaie]|in\s+remissione|storia\s+di|precedent[ei]|stabilizzat[oaie]|conclus[oaie]|non\s+pi[uù]\s+attiv[oaie])\b/iu;
const ACTIVE = /\b(?:in\s+corso|attiv[oaie]|scompensat[oaie]|in\s+scompenso|acut[oaie]|riacutizz\p{L}*|recidiv\p{L}*|progressi\p{L}*|instabil\p{L}*|in\s+terapia|in\s+trattamento|non\s+controllat[oaie]|in\s+peggioramento|recent[ei]|nuov[oaie]\s+diagnosi|in\s+follow[- ]?up)\b/iu;

function replace(value: string, pattern: RegExp, replacement = ''): string {
    return String(APPLY(REPLACE, value, [pattern, replacement]));
}

function matches(pattern: RegExp, value: string): boolean {
    return Boolean(APPLY(TEST, pattern, [value]));
}

/**
 * Keeps only the clinical statement of a diagnosis, problem or summary line: document dates,
 * "documentato il", "data del documento", file names and other provenance clauses are removed.
 * Provenance belongs to evidence, citations and source markers, never to the clinical text.
 */
export function stripDocumentProvenance(value: string): string {
    let text = replace(value, WHITESPACE, ' ');
    text = replace(text, PARENTHETICAL);
    text = replace(text, SEMICOLON_CLAUSE);
    text = replace(text, DASH_CLAUSE);
    text = replace(text, COMMA_CLAUSE);
    text = replace(text, LEADING_CLAUSE);
    text = replace(text, INLINE_RECORDING);
    text = replace(text, INLINE_SOURCE_DATE);
    for (let round = 0; round < 3; round += 1) text = replace(text, TRAILING_DATE);
    text = replace(text, EMPTY_BRACKETS);
    text = replace(replace(text, WHITESPACE, ' '), EDGE_PUNCTUATION);
    return String(APPLY(TRIM, text, []));
}

/** True when the text still states something clinical, not only metadata, dates or a bare reference. */
export function hasClinicalContent(value: string): boolean {
    const text = stripDocumentProvenance(value);
    return matches(WORD, text) && !matches(CLAUSE_ONLY, text);
}

export function cleanClinicalStatement(value: string): string {
    const text = stripDocumentProvenance(value);
    return matches(WORD, text) && !matches(CLAUSE_ONLY, text) ? text : '';
}

/** 0 = active or acute, 1 = unstated, 2 = resolved, historical or anamnestic. */
export function clinicalRelevanceRank(value: string): 0 | 1 | 2 {
    const historical = matches(HISTORICAL, value);
    const active = matches(ACTIVE, value);
    if (historical && !active) return 2;
    return active && !historical ? 0 : 1;
}
