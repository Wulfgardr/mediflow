import { splitDocumentIntoLines } from './document-excerpt';

export type DocumentInputSourceKind = 'text' | 'ocr' | 'xml';

export type DocumentNormalizationSection = {
    heading: string;
    content: string;
};

export type NormalizedDocumentInput = {
    sourceKind: DocumentInputSourceKind;
    normalizedText: string;
    sections: DocumentNormalizationSection[];
};

type NormalizeDocumentInputOptions = {
    sourceKind?: DocumentInputSourceKind | 'auto';
};

const XML_SECTION_REGEX = /<(?:\w+:)?section\b[\s\S]*?<\/(?:\w+:)?section>/giu;
const XML_BREAK_TAG_REGEX = /<\/?(?:\w+:)?(?:br|p|paragraph|content|item|caption|tr|table|tbody|thead|ul|ol|list|entry|td|th)\b[^>]*>/giu;
const XML_TAG_REGEX = /<\/?(?:\w+:)?[A-Za-z0-9_-]+\b[^>]*>/gu;
const XML_ENTITY_MAP: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
};

const HEADING_KEYWORDS = [
    'anamnesi',
    'diagnosi',
    'terapia',
    'terapie',
    'farmaci',
    'allerg',
    'esami',
    'referto',
    'conclusioni',
    'indicazioni',
    'dimission',
    'ingresso',
    'valutazione',
    'follow',
    'controll',
    'decorso',
    'quesito',
    'esito',
    'motivo',
];

const HEADING_BOUNDARY_REGEX = new RegExp(
    `\\s{2,}(?=(?:${HEADING_KEYWORDS.join('|')})\\w*)`,
    'giu',
);

function detectSourceKind(raw: string, requested: NormalizeDocumentInputOptions['sourceKind']): DocumentInputSourceKind {
    if (requested && requested !== 'auto') return requested;

    const trimmed = raw.trim();
    if (trimmed.startsWith('<') && /<(?:\w+:)?(?:ClinicalDocument|section|structuredBody|component)\b/i.test(trimmed)) {
        return 'xml';
    }

    const newlineCount = (raw.match(/\n/g) || []).length;
    const whitespaceBursts = (raw.match(/\s{2,}/g) || []).length;
    return newlineCount <= 2 && whitespaceBursts >= 4 ? 'ocr' : 'text';
}

function extractXmlTagContent(source: string, tagName: string): string {
    const pattern = new RegExp(
        `<(?:\\w+:)?${tagName}\\b[^>]*>([\\s\\S]*?)<\\/(?:\\w+:)?${tagName}>`,
        'iu',
    );
    return source.match(pattern)?.[1] ?? '';
}

function decodeXmlEntities(source: string): string {
    return source.replace(/&(#[xX][0-9A-Fa-f]+|#[0-9]+|[A-Za-z]+);/g, (_, entity: string) => {
        if (entity.startsWith('#')) {
            const codePoint = Number(entity.slice(1).replace(/^x/i, '0x'));
            return codePoint > 0 && codePoint <= 0x10ffff && (codePoint < 0xd800 || codePoint > 0xdfff) ? String.fromCodePoint(codePoint) : '';
        }

        return XML_ENTITY_MAP[entity] ?? '';
    });
}

function normalizeHeadingLabel(value: string): string {
    const trimmed = value
        .replace(/\s+/g, ' ')
        .replace(/^[\s:;.,-]+|[\s:;.,-]+$/g, '')
        .trim();

    if (!trimmed) return '';
    return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function looksLikeHeading(line: string): boolean {
    const normalized = line
        .replace(/\s+/g, ' ')
        .replace(/[:;.,-]+$/g, '')
        .trim()
        .toLowerCase();

    if (!normalized || normalized.length > 80) return false;
    if (normalized.split(/\s+/).length > 7) return false;
    if (/\b\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}\b/.test(normalized)) return false;

    return HEADING_KEYWORDS.some((keyword) => normalized.includes(keyword));
}

function extractInlineHeadingSection(line: string): DocumentNormalizationSection | null {
    const colonIndex = line.indexOf(':');
    if (colonIndex <= 0 || colonIndex > 80) return null;

    const heading = normalizeHeadingLabel(line.slice(0, colonIndex));
    const content = line.slice(colonIndex + 1).trim();
    if (!heading || !content || !looksLikeHeading(heading)) return null;

    return { heading, content };
}

function xmlFragmentToPlainText(fragment: string): string {
    return decodeXmlEntities(
        fragment
            .replace(/\r/g, '\n')
            .replace(XML_BREAK_TAG_REGEX, '\n')
            .replace(XML_TAG_REGEX, ' ')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .replace(/[ \t]{2,}/g, ' ')
            .trim(),
    );
}

function normalizeXmlSections(raw: string): { normalizedText: string; sections: DocumentNormalizationSection[] } {
    const matches = Array.from(raw.matchAll(XML_SECTION_REGEX));
    const sections: DocumentNormalizationSection[] = [];

    for (const match of matches) {
        const block = match[0];
        const heading = normalizeHeadingLabel(xmlFragmentToPlainText(extractXmlTagContent(block, 'title')));
        const content = xmlFragmentToPlainText(extractXmlTagContent(block, 'text'));

        if (!heading && !content) continue;
        sections.push({
            heading: heading || `Section ${sections.length + 1}`,
            content,
        });
    }

    if (sections.length === 0) {
        const fallbackContent = Array.from(
            raw.matchAll(/<(?:\w+:)?text\b[^>]*>([\s\S]*?)<\/(?:\w+:)?text>/giu),
        )
            .map((match) => xmlFragmentToPlainText(match[1]))
            .filter(Boolean)
            .join('\n\n');

        return {
            normalizedText: fallbackContent,
            sections: fallbackContent
                ? [{ heading: 'Narrative', content: fallbackContent }]
                : [],
        };
    }

    return {
        normalizedText: sections
            .map((section) => `${section.heading}:\n${section.content}`.trim())
            .join('\n\n'),
        sections,
    };
}

function normalizeFreeText(raw: string): { normalizedText: string; sections: DocumentNormalizationSection[] } {
    const cleaned = raw
        .replace(/\r/g, '\n')
        .replace(/([A-Za-zÀ-ÖØ-öø-ÿ])-\n(?=[A-Za-zÀ-ÖØ-öø-ÿ])/gu, '$1')
        .replace(/\u00A0/g, ' ')
        .replace(HEADING_BOUNDARY_REGEX, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    const lines = splitDocumentIntoLines(cleaned);
    const sections: DocumentNormalizationSection[] = [];
    const preamble: string[] = [];

    for (const line of lines) {
        const inlineSection = extractInlineHeadingSection(line);
        if (inlineSection) {
            sections.push(inlineSection);
            continue;
        }

        if (looksLikeHeading(line)) {
            sections.push({
                heading: normalizeHeadingLabel(line),
                content: '',
            });
            continue;
        }

        if (sections.length === 0) {
            preamble.push(line);
            continue;
        }

        const current = sections[sections.length - 1];
        current.content = current.content ? `${current.content}\n${line}` : line;
    }

    const normalizedSections = sections.filter((section) => section.content.trim().length > 0);
    const body = normalizedSections.length > 0
        ? [
            preamble.join('\n').trim(),
            ...normalizedSections.map((section) => `${section.heading}:\n${section.content}`.trim()),
        ]
            .filter(Boolean)
            .join('\n\n')
        : lines.join('\n');

    return {
        normalizedText: body,
        sections: normalizedSections,
    };
}

export function normalizeDocumentInput(
    raw: string,
    options: NormalizeDocumentInputOptions = {},
): NormalizedDocumentInput {
    const sourceKind = detectSourceKind(raw, options.sourceKind);
    const base = sourceKind === 'xml' ? normalizeXmlSections(raw) : normalizeFreeText(raw);
    const normalizedText = base.normalizedText.trim() || raw.trim();

    return {
        sourceKind,
        normalizedText,
        sections: base.sections,
    };
}
