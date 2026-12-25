import { visitSubject } from './clinical-context-lexicon';
import { isoDate, MONTHS } from './dossier-explicit-date';

const EVENT = String.raw`(?:controllo|visita|rivalutazione|consulenza|consulto|prelievo|esami|ECG|holter|ortopedia|oculistica|chirurgia|\p{L}+(?:logia|iatria|grafia|scopia|metria|gramma))`;
const QUALIFIER = String.raw`(?:\p{L}+(?:logic|iatric)[oa]|(?:oculistic|ortopedic|chirurgic|ostetric|dietistic|medic|clinic|specialistic|telefonic|periodic)[oa]|ematici|vascolare|generale|ambulatoriale|domiciliare|annuale|semestrale|(?:di|in)\s+${EVENT}|(?:del|dello|della|di)\s+(?:diabete|peso|sangue|pressione|glicemia))`;
const TITLE = String.raw`${EVENT}(?:\s+${QUALIFIER}){0,3}`;
const PLANNED = String.raw`(?:(?:piano|programma)\s*:\s*)?(?:(?:ha|avrà|farà|deve fare|da fare|fare|fissare|prenotare|programmare|(?:fissat|prenotat|programmat)[oaie])\s+)?(?:(?:un|una|il|la|lo|gli)\s+)?(?:(?:prossim|nuov)[oaie]\s+)?`;
const LINK = String.raw`(?:\s+(?:fissat|prenotat|programmat|previst)[oaie])?\s+(?:per\s+)?il\s+(?:giorno\s+)?`;
const DAY = String.raw`((?:primo|\d{1,2})[°º]?(?:\s+(?:${MONTHS.join('|')})(?:\s+(?:del\s+)?\d{4})?|[/.-]\d{1,2}[/.-](?:\d{4}|\d{2})|/\d{1,2}))`;
const PLACE = String.raw`(?:,?\s+(?:alle(?:\s+ore)?|ore)\s+\d{1,2}(?:[:.,]\d{2})?)?(?:,?\s+in\s+(?:ospedale|ambulatorio|distretto))?`;
const APPOINTMENT = new RegExp(`^(${PLANNED}(${TITLE})${LINK}${DAY}${PLACE})(?:\\.(?=\\s|$)|\\s*$|[^\\S\\n]*\\n\\s*\\n)`, 'iu');
const OPENS_SENTENCE = /(?:^|[.!?]|\nCorrezione dettata dal medico \([^\n]*\)\n)\s*$/u;
const WITHDRAWN = /annull|disdett|disdi[rc]|spostat|rinvi|rimand|cancell|posticip|anticip|\banzi\b|corregg|sbagli/iu;
const CHANGED_NEXT = /^\s*\.\s*(?:(?:no|ma|però|nel|forse)(?!\p{L})|\d|del|non\s+(?:è|più|ci|si|va|andrà|serve|conferm)|da\s+conferm|(?:è\s+)?(?:già|stat[oa]|fatt|esegui|effettua))/iu;
const UNDATED_DAYS = 183;

const plain = (text: string) => text.replace(/\s+/gu, ' ').trim().replace(/\.$/u, '').toLowerCase();
const dayMonthYear = (written: string) => MONTHS.reduce((text, name, index) => text.replace(name, String(index + 1)), written.toLowerCase())
    .replace('primo', '1').replace(/[°º]|\sdel(?=\s)/gu, '').split(/[\s/.-]+/u);

export function dictatedCheckup(values: Readonly<Record<string, string>>, source: string, start: number, end: number, visitDate: string, spoken: boolean): boolean {
    const match = APPOINTMENT.exec(source.slice(start));
    if (!match) return false;
    const [, sentence = '', title = '', written = ''] = match;
    const [day = '', month = '', year = ''] = dayMonthYear(written);
    const before = source.slice(0, start), visitYear = Number(visitDate.slice(0, 4));
    const [years, latest] = year ? [[year.padStart(4, '20')], '9999']
        : [[String(visitYear), String(visitYear + 1)], new Date(Date.parse(visitDate) + UNDATED_DAYS * 86_400_000).toISOString().slice(0, 10)];
    const { title: proposed = '', date = '', ...others } = values;
    return [
        plain(sentence) === plain(source.slice(start, end)),
        OPENS_SENTENCE.test(before),
        !WITHDRAWN.test(source),
        !CHANGED_NEXT.test(source.slice(start + sentence.length)),
        !visitSubject(source, Math.max(0, before.trimEnd().length - 1), end).excluded,
        !Object.keys(others).length,
        plain(proposed) === plain(title),
        proposed.length <= 256,
        spoken || year !== '',
        date >= visitDate,
        date <= latest,
        years.some(value => isoDate(day, month, value) === date),
    ].every(Boolean);
}
