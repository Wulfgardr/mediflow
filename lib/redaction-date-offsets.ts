const DAY_MS = 86_400_000;
const DAY_MONTH_YEAR = /^(0[1-9]|[12][0-9]|3[01])[/.-](0[1-9]|1[0-2])[/.-]((?:19|20)[0-9]{2})$/u;
const ISO_DATE = /^((?:19|20)[0-9]{2})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/u;
const YEAR_MONTH_DAY = /^((?:19|20)[0-9]{2})([/.-])(0[1-9]|1[0-2])\2(0[1-9]|[12][0-9]|3[01])$/u;
const BIRTH_CUE = /(?:\bnat[oaie]\b|\bnascita\b|\bDN\b|\bDOB\b|\bbirth|\bborn\b|\bnacid[oa]\b|\bnée? le\b|\bgeboren\b)(?:[^\r\n.!?]|\.(?!\s)){0,64}$/iu;
const LABEL_ONLY_LINE = /^[\s:.,-]*$/u;
const FIRST_DAY = Date.UTC(1900, 0, 1) / DAY_MS;
const LAST_DAY = Date.UTC(2099, 11, 31) / DAY_MS;
export const MAX_OFFSET_DAYS = 36_525;
export const ANCHOR_SPREAD_DAYS = 1_024;
export const CLINICAL_WINDOW = Object.freeze({ daysBefore: 1_826, daysAfter: 731 });

function calendarDay(year: number, month: number, day: number): number | null {
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
        ? date.getTime() / DAY_MS : null;
}

function matchedDay(text: string, patterns: readonly RegExp[]): number | null {
    if (!patterns.some(pattern => pattern.test(text))) return null;
    const parts = text.split(/[\s/.-]+/u);
    const [day, month = '', year] = parts[0]?.length === 4 ? parts.reverse() : parts;
    return calendarDay(Number(year), months.indexOf(month.toLowerCase()) + 1 || Number(month), Number(day));
}

/** Epoch day of a whole date in the Layer 1 grammar (day/month/year or year/month/day, with - / or .), or null. */
export const clinicalDateDay = (text: string): number | null => matchedDay(text, [DAY_MONTH_YEAR, YEAR_MONTH_DAY]);

const months = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
const writtenDay = new RegExp(String.raw`^([0-3]?\d)\s+(${months.join('|')})\s+((?:19|20)\d{2})$`, 'iu');
const numericDay = /^([0-3]?\d)[./-]([01]?\d)[./-]((?:19|20)\d{2})$/u;
const foreignMonths = 'january|february|march|april|may|june|july|august|september|october|november|december|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre|janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre|januar|februar|märz|juni|juli|oktober|dezember';
const dayWord = '(?:primo|uno|due|tre|quattro|cinque|sei|sette|otto|nove|dieci|(?:un|do|tre|quattor|quin|se)dici|dicia(?:ssette|nnove)|diciotto|vent(?:i(?:due|tr[eé]|quattro|cinque|sei|sette|nove)?|uno|otto)|trent(?:a|uno))';
const registryDate = String.raw`(?:19|20)\d{2}-\d{2}-\d{2}|[0-3]?\d[./-][01]?\d[./-](?:19|20)\d{2}|[0-3]?\d\s+(?:${months.join('|')})\s+(?:19|20)\d{2}`;
const cuedDate = String.raw`(?<!apgar[^.;\r\n]{0,24})[0-3]?\d(?<separator>[./-])[0-3]?\d\k<separator>(?:(?:19|20)\d{2}|\d{2})|(?:[0-3]?\d|(?<!\p{L})${dayWord})(?:\.|st|nd|rd|th|º|°)?\s+(?:(?:de|di|of)\s+)?(?:${months.join('|')}|${foreignMonths})\s+(?:del?\s+)?(?:(?:19|20)\d{2}|['’]?\d{2}|(?:mille|duemila)\p{L}*)|(?<!\p{L})(?:${foreignMonths})\s+[0-3]?\d(?:st|nd|rd|th)?,?\s+(?:19|20)\d{2}`;
const dateMention = new RegExp(String.raw`(?<!\d)(?:${registryDate}|${cuedDate})(?!\d)`, 'giu');

export const writtenDateDay = (text: string): number | null => matchedDay(text, [ISO_DATE, numericDay, writtenDay]);

export function birthDateMentions(text: string, registry: ReadonlySet<number>) {
    return [...text.matchAll(dateMention)].filter(match => {
        const day = writtenDateDay(match[0]);
        return (day !== null && registry.has(day)) || followsBirthCue(text.slice(Math.max(0, match.index - 160), match.index));
    });
}

export function birthDateDays(values: readonly string[] | undefined): ReadonlySet<number> {
    return new Set((values ?? []).map(value => writtenDateDay(value.trim())).filter(day => day !== null));
}

export function followsBirthCue(textBefore: string): boolean {
    const lines = textBefore.slice(-160).split(/\r?\n/u);
    const current = lines.pop() ?? '';
    if (BIRTH_CUE.test(current)) return true;
    if (!LABEL_ONLY_LINE.test(current)) return false;
    return BIRTH_CUE.test(lines.findLast(line => line.trim()) ?? '');
}

export function inClinicalWindow(day: number, reference: number): boolean {
    return day >= reference - CLINICAL_WINDOW.daysBefore && day <= reference + CLINICAL_WINDOW.daysAfter;
}

export function registryNameWords(names: readonly string[] | undefined): ReadonlySet<string> {
    return new Set((names ?? []).flatMap(nameWords));
}

export function nameWords(text: string): string[] {
    return text.normalize('NFC').toLocaleLowerCase('it-IT').match(/[\p{L}\p{M}]+/gu) ?? [];
}

export function offsetFromAnchor(day: number, anchor: number): number | null {
    const offset = day - anchor;
    return Math.abs(offset) <= MAX_OFFSET_DAYS ? offset : null;
}

export function dayFromOffset(anchor: number, offset: number): number | null {
    const day = anchor + offset;
    return Number.isSafeInteger(offset) && Math.abs(offset) <= MAX_OFFSET_DAYS && day >= FIRST_DAY && day <= LAST_DAY ? day : null;
}

export function formatDay(day: number): string {
    const date = new Date(day * DAY_MS);
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${pad(date.getUTCDate())}/${pad(date.getUTCMonth() + 1)}/${date.getUTCFullYear()}`;
}
