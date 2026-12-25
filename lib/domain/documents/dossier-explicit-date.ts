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

export const MONTHS = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
const NAMED_DATE = new RegExp(String.raw`(\d{1,2})\s+(${MONTHS.join('|')})\s+(\d{4})`, 'giu');

export function writtenIsoDates(text: string): ReadonlySet<string | null> {
    const dates = new Set<string | null>();
    text.replace(/(\d{4})-(\d{2})-(\d{2})/gu, '$3/$2/$1')
        .replace(NAMED_DATE, (_, day: string, month: string, year: string) => `${day}/${MONTHS.indexOf(month.toLowerCase()) + 1}/${year}`)
        .replace(new RegExp(String.raw`(?<!\d)${DAY_MONTH_YEAR}(?!\d)`, 'gu'), (written, day: string, month: string, year: string) => { dates.add(isoDate(day, month, year)); return written; });
    return dates;
}
