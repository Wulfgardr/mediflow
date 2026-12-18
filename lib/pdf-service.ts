export interface ExtractedPatientData {
    firstName?: string;
    lastName?: string;
    taxCode?: string;
    birthDate?: Date;
    address?: string;
    notes?: string;
    rawText: string;
    source: 'regex';
    confidence: number;
}

const PERSON_PLACEHOLDER_TOKENS = new Set([
    'NOME', 'COGNOME', 'COGNOME E NOME', 'NOME E COGNOME', 'PAZIENTE', 'ASSISTITO', 'SIG', 'SIG.', 'SIGRA', 'SIG.RA',
]);

function sanitizePersonValue(value: string | undefined): string | undefined {
    if (!value) return undefined;

    const normalized = value
        .replace(/\s+/g, ' ')
        .replace(/^[\s:;.,-]+|[\s:;.,-]+$/g, '')
        .trim();

    const upper = normalized.toUpperCase();
    const placeholder = (word: string) => PERSON_PLACEHOLDER_TOKENS.has(word);
    if (!/[A-Za-zÀ-ÖØ-öø-ÿ]/.test(normalized) || placeholder(upper) || upper.split(' ').every(placeholder)) return undefined;
    return normalized;
}

function stripPatientIdentityTail(value: string): string {
    return value
        .replace(/\s*,?\s*(?:nat[oa]|data\s+di\s+nascita|nato\s+a)\b.*$/i, '')
        .replace(/\s*,?\s*(?:codice\s+fiscale|cf|indirizzo|telefono|cellulare|residente)\b.*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function extractPatientName(text: string): { firstName?: string; lastName?: string } {
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

    let firstName: string | undefined;
    let lastName: string | undefined;

    for (const line of lines) {
        const nameMatch = line.match(/^nome(?!\s*(?:e|\/|-)?\s*cognome)\s*[:.]?\s*(.+)$/i);
        if (!firstName && nameMatch) {
            firstName = sanitizePersonValue(stripPatientIdentityTail(nameMatch[1]));
            continue;
        }

        const surnameMatch = line.match(/^cognome(?!\s*(?:e|\/|-)?\s*nome)\s*[:.]?\s*(.+)$/i);
        if (!lastName && surnameMatch) {
            lastName = sanitizePersonValue(stripPatientIdentityTail(surnameMatch[1]));
            continue;
        }

        const fullNameMatch = line.match(/^(cognome\s*(?:e|\/|-)?\s*nome|nome\s*(?:e|\/|-)?\s*cognome|sig(?:\.|\.ra)?|signor(?:a)?)\s*[:.]?\s*(.+)$/i);
        if (fullNameMatch) {
            const label = fullNameMatch[1].toLowerCase();
            const candidate = sanitizePersonValue(stripPatientIdentityTail(fullNameMatch[2]));
            if (!candidate) continue;
            const parts = candidate.split(/\s+/).filter(Boolean);
            if (parts.length >= 2) {
                const surnameFirst = /^cognome\b/i.test(label);
                const given = surnameFirst ? parts.slice(-1).join(' ') : parts.slice(0, -1).join(' ');
                const family = surnameFirst ? parts.slice(0, -1).join(' ') : parts.slice(-1).join(' ');
                firstName ||= sanitizePersonValue(given);
                lastName ||= sanitizePersonValue(family);
            }
        }
    }

    if (!firstName || !lastName) {
        const cleanText = text.replace(/\s+/g, ' ');
        const fallbackName = cleanText.match(/(?:^|\b)nome\s*[:.]?\s*([A-Za-zÀ-ÖØ-öø-ÿ' -]{2,60}?)(?=\s+(?:cognome|codice|cf|nato|nata|data|indirizzo|telefono|medico|$))/i);
        const fallbackSurname = cleanText.match(/(?:^|\b)cognome\s*[:.]?\s*([A-Za-zÀ-ÖØ-öø-ÿ' -]{2,60}?)(?=\s+(?:nome|codice|cf|nato|nata|data|indirizzo|telefono|medico|$))/i);
        firstName ||= sanitizePersonValue(fallbackName?.[1]);
        lastName ||= sanitizePersonValue(fallbackSurname?.[1]);
    }

    return { firstName, lastName };
}

function extractPatientAddress(text: string): string | undefined {
    const cleanText = text.replace(/\s+/g, ' ');
    const match = cleanText.match(/\bindirizzo\s*[:.]?\s*(.{4,140}?)(?=\s+(?:ausl|asl|medico curante|diagnosi|farmaco|posologia|codice fiscale|cf|telefono|data\b|$))/i);
    if (!match?.[1]) return undefined;

    const address = match[1]
        .replace(/^[\s:;.,-]+|[\s:;.,-]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();

    return /[A-Za-zÀ-ÖØ-öø-ÿ]/.test(address) ? address : undefined;
}

function extractClinicalValueAfterLabelLine(text: string): string | undefined {
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

    for (const [index, line] of lines.entries()) {
        const next = lines[index + 1];
        if (/\bdiagnosi\b/i.test(line) && next && !/^(?:farmaco|posologia|terapia|data|medico|firma)\b/i.test(next)) {
            return next.replace(/\s+/g, ' ');
        }
    }
    return undefined;
}

function parseItalianBirthDate(value: string): Date | undefined {
    const [day, month, year] = value.split(/[\/\-.]/).map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));

    return date.getUTCFullYear() === year
        && date.getUTCMonth() === month - 1
        && date.getUTCDate() === day
        ? date
        : undefined;
}

export function parsePatientData(text: string): ExtractedPatientData {
    const data: ExtractedPatientData = { rawText: text, source: 'regex', confidence: 0.6 };

    const cleanText = text.replace(/\s+/g, ' ');

    const cfRegex = /(?<![\p{L}\p{N}])[A-Za-z]{6}[0-9LMNPQRSTUVlmnpqrstuv]{2}[A-Za-z][0-9LMNPQRSTUVlmnpqrstuv]{2}[A-Za-z][0-9LMNPQRSTUVlmnpqrstuv]{3}[A-Za-z](?![\p{L}\p{N}])/u;
    const cfMatch = cleanText.match(cfRegex);
    if (cfMatch) data.taxCode = cfMatch[0].toUpperCase();

    // Only keyword-anchored dates qualify: an unanchored fallback would promote the first
    // date in the document (visit/print/report date) to birth date, which is clinically
    // worse than leaving birthDate empty.
    const dateKeywords = /\b(?:nato|nata|nascita)\b(?:\s+a\s+(?:(?!\bil\b)[A-Za-zÀ-ÖØ-öø-ÿ'\u2019 -]){2,80}?\s+il|\s+il)?\s*[:\.]?\s*(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{4})/i;
    const dateMatch = cleanText.match(dateKeywords);
    if (dateMatch) {
        const [, dateStr] = dateMatch;
        data.birthDate = parseItalianBirthDate(dateStr);
    }

    Object.assign(data, extractPatientName(text));
    data.address = extractPatientAddress(text);
    const start = cleanText.search(/diagnosi|motivo|anamnesi|storia|problema|conclusioni|valutazione|quesito/i);
    if (start < 0) return data;
    const snippet = cleanText.slice(start, start + 400).replace(/^[^:]{0,19}:/, '');
    const [notes] = snippet.split(/terapia|farmaco|posologia|prossimo|data|firma|cordiali|referto|medico/i, 1);
    const clinical = notes?.trim();
    data.notes = clinical && clinical.length > 5 ? clinical : undefined;
    if (/^diagnosi\b.*\bscelta\b/i.test(data.notes || '')) data.notes = extractClinicalValueAfterLabelLine(text) || data.notes;
    return data;
}
