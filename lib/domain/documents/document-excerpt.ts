const LONG_DOCUMENT_LINE_CHARS = 240;

const DOCUMENT_SIGNAL_KEYWORDS = [
    'anamnesi',
    'allerg',
    'diagnosi',
    'esito',
    'ricovero',
    'ingresso',
    'dimission',
    'terapia',
    'farmac',
    'domiciliar',
    'prescr',
    'indicazioni',
    'follow',
    'controll',
    'riabilit',
    'deambul',
    'cammino',
    'barthel',
    'tinetti',
    'nrs',
    'adi',
    'caregiver',
    'assist',
    'esami',
    'ematic',
    'laborator',
    'ecg',
    'referto',
    'valutazione',
    'conclusioni',
    'quesito',
    'istolog',
    'biops',
    'vaccin',
    'patologia',
    'icd',
    'codice',
];

const DOCUMENT_HEADING_SPLIT_REGEX = new RegExp(
    `\\s{2,}(?=(?:${DOCUMENT_SIGNAL_KEYWORDS.join('|')})\\w*)`,
    'iu',
);
const DOCUMENT_SENTENCE_SPLIT_REGEX = /(?<=[.;!?])\s+(?=[A-ZÀ-ÖØ-Þ0-9])/u;

function splitLongDocumentLine(line: string): string[] {
    let parts = [line.trim()];

    for (const splitter of [DOCUMENT_HEADING_SPLIT_REGEX, DOCUMENT_SENTENCE_SPLIT_REGEX]) {
        parts = parts.flatMap((part) => {
            const trimmed = part.trim();
            if (!trimmed) return [];
            if (trimmed.length <= LONG_DOCUMENT_LINE_CHARS) return [trimmed];

            const fragments = trimmed
                .split(splitter)
                .map((fragment) => fragment.trim())
                .filter(Boolean);

            return fragments.length > 1 ? fragments : [trimmed];
        });
    }

    return parts;
}

export function splitDocumentIntoLines(text: string): string[] {
    return text
        .replace(/\r/g, '\n')
        .split(/\n+/)
        .flatMap((line) => splitLongDocumentLine(line))
        .map((line) => line.trim())
        .filter(Boolean);
}
