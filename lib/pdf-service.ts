import type { DocumentDiagnosisSuggestion, DocumentQualityLevel } from './db';
import type {
    SmartImportConfidence,
    SmartImportDiagnosisExtraction,
    SmartImportServicePrescriptionExtraction,
    SmartImportTherapyExtraction,
    TherapySuggestionState,
} from './ai-task-contracts';
// Client-side text parsing only - Extraction happens on server via API

export interface ExtractedPatientData {
    firstName?: string;
    lastName?: string;
    taxCode?: string;
    birthDate?: Date;
    address?: string;
    phone?: string;
    diagnosis?: string;
    medications?: string[];
    notes?: string;
    diagnoses?: DocumentDiagnosisSuggestion[];
    problemStatements?: SmartImportDiagnosisExtraction[];
    therapyCandidates?: SmartImportTherapyExtraction[];
    servicePrescriptions?: SmartImportServicePrescriptionExtraction[];
    reviewDiagnoses?: ExtractedPatientReviewDiagnosis[];
    reviewTherapies?: ExtractedPatientReviewTherapy[];
    documentSummary?: string;
    documentQuality?: {
        level: DocumentQualityLevel;
        reason?: string;
    };
    rawText: string;
    source: 'ai' | 'regex' | 'hybrid';  // Track extraction method
    confidence: number;  // 0-1 confidence score
}

export interface ExtractedPatientReviewDiagnosis {
    label: string;
    code: string;
    description: string;
    system: 'ICD-9' | 'ICD-10' | 'ICD-11';
    evidence?: string;
    confidence?: SmartImportConfidence;
    blockedReason?: string;
    sourceType?: 'explicit_document_code' | 'reviewable_local_match';
}

export interface ExtractedPatientReviewTherapy {
    drugName: string;
    dosage?: string;
    activePrinciple?: string;
    motivation?: string;
    aic?: string;
    atc?: string;
    confidence?: SmartImportConfidence;
    therapyState: TherapySuggestionState;
    matchType: 'catalog' | 'manual' | 'none';
    evidence?: string;
    blockedReason?: string;
    sourceType?: 'document_explicit' | 'reviewable_local_match';
}

const PERSON_PLACEHOLDER_TOKENS = new Set([
    'NOME',
    'COGNOME',
    'COGNOME E NOME',
    'NOME E COGNOME',
    'PAZIENTE',
    'ASSISTITO',
    'SIG',
    'SIG.',
    'SIGRA',
    'SIG.RA'
]);

function sanitizePersonValue(value: string | undefined): string | undefined {
    if (!value) return undefined;

    const normalized = value
        .replace(/\s+/g, ' ')
        .replace(/^[\s:;.,-]+|[\s:;.,-]+$/g, '')
        .trim();

    if (!normalized || !/[A-Za-zÀ-ÖØ-öø-ÿ]/.test(normalized)) {
        return undefined;
    }

    const upper = normalized.toUpperCase();
    if (PERSON_PLACEHOLDER_TOKENS.has(upper)) {
        return undefined;
    }

    const tokens = upper.split(/\s+/);
    if (tokens.every((token) => PERSON_PLACEHOLDER_TOKENS.has(token))) {
        return undefined;
    }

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
    const lines = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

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
    const lines = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

    for (let index = 0; index < lines.length; index += 1) {
        if (!/\bdiagnosi\b/i.test(lines[index])) continue;

        for (let cursor = index + 1; cursor < Math.min(lines.length, index + 4); cursor += 1) {
            const candidate = lines[cursor].trim();
            if (!candidate) continue;
            if (/^(?:farmaco|posologia|terapia|data|medico|firma)\b/i.test(candidate)) break;
            return candidate.replace(/\s+/g, ' ').trim();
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

    // Clean text: remove excessive whitespace
    const cleanText = text.replace(/\s+/g, ' ');

    // 1. C.F.
    const cfRegex = /(?<![\p{L}\p{N}])[A-Za-z]{6}[0-9LMNPQRSTUVlmnpqrstuv]{2}[A-Za-z][0-9LMNPQRSTUVlmnpqrstuv]{2}[A-Za-z][0-9LMNPQRSTUVlmnpqrstuv]{3}[A-Za-z](?![\p{L}\p{N}])/u;
    const cfMatch = cleanText.match(cfRegex);
    if (cfMatch) data.taxCode = cfMatch[0].toUpperCase();

    // 2. BIRTH DATE
    // Only keyword-anchored dates qualify: an unanchored fallback would promote the first
    // date in the document (visit/print/report date) to birth date, which is clinically
    // worse than leaving birthDate empty.
    const dateKeywords = /\b(?:nato|nata|nascita)\b(?:\s+a\s+(?:(?!\bil\b)[A-Za-zÀ-ÖØ-öø-ÿ'\u2019 -]){2,80}?\s+il|\s+il)?\s*[:\.]?\s*(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{4})/i;
    const dateMatch = cleanText.match(dateKeywords);
    if (dateMatch) {
        const [, dateStr] = dateMatch;
        data.birthDate = parseItalianBirthDate(dateStr);
    }

    // 3. NAME
    const extractedName = extractPatientName(text);
    data.firstName = extractedName.firstName;
    data.lastName = extractedName.lastName;
    data.address = extractPatientAddress(text);

    // 4. NOTES / DIAGNOSIS (Improved with Context Window)
    // Keywords to start capture
    const startKeywords = ['diagnosi', 'motivo', 'anamnesi', 'storia', 'problema', 'conclusioni', 'valutazione', 'quesito'];
    // Keywords to stop capture (next section headers)
    const stopKeywords = ['terapia', 'farmaco', 'posologia', 'prossimo', 'data', 'firma', 'cordiali', 'referto', 'medico'];

    // Find the first occurrence of a start keyword
    let bestIndex = -1;
    for (const kw of startKeywords) {
        const idx = cleanText.toLowerCase().indexOf(kw);
        // We want the earliest occurrence that isn't at the very start (avoid false positives if doc ID matches?)
        if (idx !== -1 && (bestIndex === -1 || idx < bestIndex)) {
            bestIndex = idx;
        }
    }

    if (bestIndex !== -1) {
        // Capture up to 400 chars or until a stop keyword
        const maxLen = 400;
        let snippet = cleanText.substring(bestIndex, bestIndex + maxLen);

        // Try to trim the start (remove "Diagnosi:")
        const colonIdx = snippet.indexOf(':');
        if (colonIdx !== -1 && colonIdx < 20) {
            snippet = snippet.substring(colonIdx + 1);
        }

        // Try to cut off at stop keywords
        let cutIndex = snippet.length;
        for (const stopKw of stopKeywords) {
            const idx = snippet.toLowerCase().indexOf(stopKw);
            if (idx !== -1 && idx < cutIndex) {
                cutIndex = idx;
            }
        }

        data.notes = snippet.substring(0, cutIndex).trim();

        // Cleanup if it starts with "1." or similar list markers but keeps going
        if (data.notes.length > 5) {
            // It's a valid extract
        } else {
            data.notes = undefined; // Too short to be useful
        }

        const nextLineClinicalValue = extractClinicalValueAfterLabelLine(text);
        if (nextLineClinicalValue && /^diagnosi\b.*\bscelta\b/i.test(data.notes || '')) {
            data.notes = nextLineClinicalValue;
        }
    }

    return data;
}
