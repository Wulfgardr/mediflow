import { isEncryptedFieldValue, isLockedDataPlaceholder } from './locked-field-guard.ts';

export function formatPatientNamePart(value: string): string {
    const lower = value.toLowerCase();
    if ((value !== lower && value !== value.toUpperCase()) || isEncryptedFieldValue(value) || isLockedDataPlaceholder(value)) return value;
    return lower.replace(/(^|[\s.'’ʼ\p{Pd}])(\p{L})/gu, (_, separator: string, letter: string) => {
        const [initial, ...rest] = letter.toUpperCase();
        return separator + initial + rest.join('').toLowerCase();
    });
}

export function patientDisplayName(
    patient: { firstName?: string | null; lastName?: string | null },
    order: 'family-first' | 'given-first' = 'family-first',
): string {
    const parts = order === 'family-first' ? [patient.lastName, patient.firstName] : [patient.firstName, patient.lastName];
    return parts.map(part => formatPatientNamePart(part?.trim() ?? '')).filter(Boolean).join(' ');
}

export const PATIENT_IDENTIFIER_DUPLICATE = {
    code: 'PATIENT_IDENTIFIER_DUPLICATE',
    error: 'Un altro paziente di questo ambulatorio ha già lo stesso identificativo. Apri la scheda esistente prima di proseguire.',
} as const;
export class PatientIdentifierConflictError extends Error {
    constructor() { super(PATIENT_IDENTIFIER_DUPLICATE.error); this.name = 'PatientIdentifierConflictError'; }
}
export const IDENTIFIER_TYPES = ['cf', 'stp', 'eni', 'passport', 'other', 'none'] as const;
export type PatientIdentifierType = typeof IDENTIFIER_TYPES[number];
export type BirthDatePrecision = 'exact' | 'estimated' | 'unknown';
export const IDENTIFIER_LABELS: Record<PatientIdentifierType, string> = {
    cf: 'Codice fiscale', stp: 'Codice STP', eni: 'Codice ENI', passport: 'Documento estero',
    other: 'Altro identificativo', none: 'Nessun identificativo per ora',
};
const digits = 'LMNPQRSTUV';
const odd = [1, 0, 5, 7, 9, 13, 15, 17, 19, 21, 2, 4, 18, 20, 11, 3, 6, 8, 12, 14, 16, 10, 22, 25, 24, 23];
export function decodeTaxCodeDigits(value: string): string {
    return value.replace(/[LMNPQRSTUV]/g, char => String(digits.indexOf(char)));
}
export function isValidItalianTaxCode(value: string): boolean {
    if (/[^A-Za-z0-9]/.test(value.trim())) return false;
    const cf = value.trim().toUpperCase();
    if (!/^[A-Z]{6}[0-9LMNPQRSTUV]{2}[ABCDEHLMPRST][0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{3}[A-Z]$/.test(cf)) return false;
    const day = Number(decodeTaxCodeDigits(cf.slice(9, 11)));
    if (!(day >= 1 && day <= 31 || day >= 41 && day <= 71)) return false;
    let sum = 0;
    for (let i = 0; i < 15; i++) {
        const code = cf.charCodeAt(i);
        const n = code >= 65 ? code - 65 : code - 48;
        sum += i % 2 === 0 ? odd[n] : n;
    }
    return cf[15] === String.fromCharCode(65 + sum % 26);
}
export function taxCodeBirthDetails(value: string | null | undefined): { yearSuffix: number; month: number; day: number; sex: 'M' | 'F' } | null {
    if (typeof value !== 'string' || !isValidItalianTaxCode(value)) return null;
    const code = value.trim().toUpperCase();
    const dayCode = Number(decodeTaxCodeDigits(code.slice(9, 11)));
    return {
        yearSuffix: Number(decodeTaxCodeDigits(code.slice(6, 8))),
        month: 'ABCDEHLMPRST'.indexOf(code[8]) + 1,
        day: dayCode > 40 ? dayCode - 40 : dayCode,
        sex: dayCode > 40 ? 'F' : 'M',
    };
}

export function taxCodeNamePart(value: string, given: boolean): string {
    const letters = value.normalize('NFD').toUpperCase().replace(/[^A-Z]/gu, '');
    const consonants = letters.replace(/[AEIOU]/gu, '');
    if (given && consonants.length >= 4) return consonants.charAt(0) + consonants.slice(2, 4);
    return (consonants + letters.replace(/[^AEIOU]/gu, '') + 'XXX').slice(0, 3);
}
type PatientName = { firstName: string; lastName: string };
export function nameMatchesTaxCode({ firstName, lastName }: PatientName, taxCode: string): boolean {
    return taxCode.trim().toUpperCase().startsWith(taxCodeNamePart(lastName, false) + taxCodeNamePart(firstName, true));
}

export const PATIENT_NAMESAKE_REVIEW = {
    code: 'PATIENT_NAMESAKE_REVIEW_REQUIRED',
    error: 'C’è già una scheda con un nome simile. Controllala prima di crearne una nuova.',
} as const;
export const foldPatientName = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
export const seenChart = ({ id, version }: { id: string; version?: number }) => `${id}:${version}`;
const nameWords = (value: string) => foldPatientName(value).split(/\P{L}+/u).filter(Boolean);
const covers = (words: string[], other: string[]) =>
    words.toSorted((a, b) => b.length - a.length).reduce((left, word) => left.replace(word, ''), other.join('')) === '';
const sameWords = (one: string[], other: string[]) => covers(one, other) || covers(other, one);
export function isPatientNamesake(identity: PatientName & { taxCode: string }, patient: PatientName): boolean {
    if (nameMatchesTaxCode(patient, identity.taxCode)) return true;
    const given = nameWords(identity.firstName), family = nameWords(identity.lastName);
    const storedGiven = nameWords(patient.firstName), storedFamily = nameWords(patient.lastName), stored = [...storedGiven, ...storedFamily];
    if ([given, family, stored].some(words => !words.length)) return false;
    const name = given.join(''), storedName = storedGiven.join('');
    return sameWords([...given, ...family], stored) || (sameWords(family, storedFamily) && (name.includes(storedName) || storedName.includes(name)));
}

export function birthDateMatchesTaxCode(value: string, date: string): boolean {
    const cf = taxCodeBirthDetails(value);
    const birth = new Date(date + 'T00:00:00Z');
    return Boolean(cf && Number.isFinite(birth.getTime()) && birth.getTime() <= Date.now()
        && birth.toISOString().slice(0, 10) === date && birth.getUTCFullYear() % 100 === cf.yearSuffix
        && birth.getUTCMonth() + 1 === cf.month && birth.getUTCDate() === cf.day);
}

export function inferIdentifierType(value?: string | null): PatientIdentifierType {
    const normalized = value?.trim().toUpperCase() ?? '';
    return /^STP[0-9]{13}$/.test(normalized) ? 'stp' : /^ENI[0-9]{13}$/.test(normalized) ? 'eni' : normalized ? 'cf' : 'none';
}
export function inferLegacyIdentifierType(value: string): PatientIdentifierType {
    const type = inferIdentifierType(value);
    return type === 'none' ? 'cf' : type;
}
export function normalizeIdentifierValue(type: PatientIdentifierType, value: string): string {
    return ['cf', 'stp', 'eni'].includes(type) ? value.trim().toUpperCase() : value.trim();
}
export function identifierError(type: unknown, value: unknown): string | null {
    if (!IDENTIFIER_TYPES.includes(type as PatientIdentifierType)) return 'Scegli il tipo di identificativo.';
    if (type === 'none') return value === undefined || value === null || value === '' ? null : 'Scegliendo nessun identificativo, lascia vuoto il valore.';
    if (typeof value !== 'string' || !value.trim()) return 'Inserisci l’identificativo del paziente.';
    if (type === 'cf') return isValidItalianTaxCode(value) ? null : 'Controlla il codice fiscale: formato o carattere finale non corretto.';
    if (type === 'stp' || type === 'eni') return new RegExp(`^${type.toUpperCase()}[0-9]{13}$`).test(value.trim().toUpperCase()) ? null : `Il codice ${type.toUpperCase()} deve avere il prefisso ${type.toUpperCase()} seguito da 13 cifre.`;
    return value.trim().length <= 128 && !/[\u0000-\u001f\u007f]/.test(value) ? null : 'L’identificativo deve contenere al massimo 128 caratteri, senza caratteri di controllo.';
}
export type PatientIdentityInput = {
    identifierType?: PatientIdentifierType; taxCode?: string | null;
    birthDate?: Date | string | null; birthDatePrecision?: BirthDatePrecision; birthYear?: number | null;
};
export function birthError(input: PatientIdentityInput): string | null {
    const precision = input.birthDatePrecision ?? (input.birthDate ? 'exact' : input.birthYear != null ? 'estimated' : 'unknown');
    if (!['exact', 'estimated', 'unknown'].includes(precision)) return 'Scegli quanto conosci della data di nascita.';
    if (precision === 'exact') {
        const date = input.birthDate ? new Date(input.birthDate) : null;
        if (!date || !Number.isFinite(date.getTime()) || date.getTime() > Date.now()) return 'Inserisci una data di nascita valida, non futura.';
        if (typeof input.birthDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.birthDate) && date.toISOString().slice(0, 10) !== input.birthDate) return 'La data di nascita non esiste nel calendario.';
        if (input.birthYear != null) return 'Con la data esatta, lascia vuoto l’anno stimato.';
    } else if (precision === 'estimated') {
        if (!Number.isInteger(input.birthYear) || input.birthYear! < 1850 || input.birthYear! > new Date().getFullYear()) return 'Inserisci un anno di nascita stimato valido, non futuro.';
        if (input.birthDate) return 'Con l’anno stimato, lascia vuota la data esatta.';
    } else if (input.birthDate || input.birthYear != null) return 'Se la nascita è sconosciuta, lascia vuoti data e anno.';
    if ((input.identifierType ?? inferIdentifierType(input.taxCode)) === 'none' && precision === 'unknown') return 'Senza identificativo serve la data di nascita oppure l’anno stimato.';
    return null;
}
/** Precisione da usare in lettura. Una riga scritta senza precisione (writer
    diretti su SQLite, seed, archivi aggiornati dopo la migrazione) riceve il
    default «unknown» anche quando ha la data: in lettura vale come data esatta,
    e con il solo anno come stima. La validazione delle scritture resta stretta. */
export function effectiveBirthDatePrecision(input: Pick<PatientIdentityInput, 'birthDate' | 'birthDatePrecision' | 'birthYear'>): BirthDatePrecision {
    const stored = input.birthDatePrecision;
    if (stored && stored !== 'unknown') return stored;
    return input.birthDate ? 'exact' : input.birthYear != null ? 'estimated' : 'unknown';
}

const OLDEST_PLAUSIBLE_AGE = 115;
function completedYears(year: number, month: number, day: number, now: Date): number {
    const beforeBirthday = now.getUTCMonth() + 1 < month || now.getUTCMonth() + 1 === month && now.getUTCDate() < day;
    return now.getUTCFullYear() - year - Number(beforeBirthday);
}
export function patientAgeLabel(patient: PatientIdentityInput, now = new Date()): string | null {
    const precision = effectiveBirthDatePrecision(patient);
    if (precision === 'exact' && patient.birthDate) {
        const birth = new Date(patient.birthDate);
        if (!Number.isFinite(birth.getTime()) || birth > now) return null;
        const age = completedYears(birth.getUTCFullYear(), birth.getUTCMonth() + 1, birth.getUTCDate(), now);
        return `${age} ${age === 1 ? 'anno' : 'anni'}`;
    }
    const year = precision === 'estimated' ? patient.birthYear : null;
    const code = !year && (patient.identifierType ?? inferIdentifierType(patient.taxCode)) === 'cf' ? taxCodeBirthDetails(patient.taxCode) : null;
    if (code) {
        const age = completedYears(2000 + code.yearSuffix, code.month, code.day, now);
        return age < 0 ? `circa ${age + 100} anni` : age <= OLDEST_PLAUSIBLE_AGE - 100 ? `circa ${age} o ${age + 100} anni` : `circa ${age} anni`;
    }
    return year && year <= now.getUTCFullYear() ? `circa ${now.getUTCFullYear() - year} anni` : null;
}
