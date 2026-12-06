const DAY_MONTH_YEAR = String.raw`(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})`;
const LABELED_DATE = new RegExp(String.raw`\b(?:data(?:\s+(?:del|della|di))?(?:\s+(referto|prelievo|visita|esame|emissione|prescrizione|dimissione|documento|accettazione|refertazione))?)\s*[:.]?\s*${DAY_MONTH_YEAR}`, 'iu');

export function isoDate(day: string, month: string, year: string): string | null {
    const d = Number(day); const m = Number(month); const y = Number(year);
    if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1) return null;
    const date = new Date(Date.UTC(y, m - 1, d));
    if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
    return `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function firstExplicitDossierDate(text: string): string | null {
    const match = LABELED_DATE.exec(text);
    return match ? isoDate(match[2], match[3], match[4]) : null;
}

export function explicitDossierDateSpans(text: string) {
    return [...text.matchAll(new RegExp(LABELED_DATE.source, 'giu'))].map(match => ({
        date: isoDate(match[2], match[3], match[4]), role: match[1]?.toLocaleLowerCase('it-IT'),
        start: match.index, end: match.index + match[0].length,
    }));
}
