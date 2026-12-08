export type CalendarPattern =
    | 'dd/MM'
    | 'dd/MM/yyyy'
    | 'dd/MM/yyyy HH:mm'
    | 'dd MMM yyyy'
    | 'dd MMMM yyyy'
    | 'dd MMMM yyyy HH:mm'
    | 'HH:mm';

export const CALENDAR_PATTERNS: readonly CalendarPattern[] = Object.freeze([
    'dd/MM', 'dd/MM/yyyy', 'dd/MM/yyyy HH:mm', 'dd MMM yyyy', 'dd MMMM yyyy', 'dd MMMM yyyy HH:mm', 'HH:mm',
]);

type WallClock = Readonly<{
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
    millisecond: number;
}>;

type MonthWidth = 'short' | 'long';

function italianMonthNames(width: MonthWidth): readonly string[] {
    const formatter = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: width, timeZone: 'UTC' });
    return Object.freeze(Array.from({ length: 12 }, (_, month) => {
        const name = formatter.formatToParts(new Date(Date.UTC(2000, month, 15))).find(part => part.type === 'month');
        if (!name) throw new Error('Intl non fornisce il nome del mese italiano.');
        return name.value;
    }));
}

const MONTH_NAMES: Readonly<Record<MonthWidth, readonly string[]>> = Object.freeze({
    short: italianMonthNames('short'),
    long: italianMonthNames('long'),
});

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
    const cached = zoneFormatters.get(timeZone);
    if (cached) return cached;
    const created = new Intl.DateTimeFormat('en-US', {
        timeZone, calendar: 'gregory', numberingSystem: 'latn', hourCycle: 'h23', era: 'short',
        year: 'numeric', month: 'numeric', day: 'numeric',
        hour: 'numeric', minute: 'numeric', second: 'numeric', fractionalSecondDigits: 3,
    });
    zoneFormatters.set(timeZone, created);
    return created;
}

function zonedWallClock(date: Date, timeZone: string): WallClock {
    const fields = new Map<string, string>();
    for (const part of zoneFormatter(timeZone).formatToParts(date)) fields.set(part.type, part.value);
    const field = (type: string): number => {
        const value = Number(fields.get(type));
        if (!Number.isInteger(value)) throw new Error(`Intl non fornisce il campo ${type} per ${timeZone}.`);
        return value;
    };
    const eraYear = field('year');
    return {
        year: fields.get('era') === 'BC' ? 1 - eraYear : eraYear,
        month: field('month') - 1,
        day: field('day'),
        hour: field('hour'),
        minute: field('minute'),
        second: field('second'),
        millisecond: field('fractionalSecond'),
    };
}

function localWallClock(date: Date): WallClock {
    return {
        year: date.getFullYear(),
        month: date.getMonth(),
        day: date.getDate(),
        hour: date.getHours(),
        minute: date.getMinutes(),
        second: date.getSeconds(),
        millisecond: date.getMilliseconds(),
    };
}

function wallClock(date: Date, timeZone: string | undefined): WallClock {
    return timeZone === undefined ? localWallClock(date) : zonedWallClock(date, timeZone);
}

function compareWithinYear(left: WallClock, right: WallClock): number {
    return Math.sign(left.month - right.month || left.day - right.day || left.hour - right.hour
        || left.minute - right.minute || left.second - right.second || left.millisecond - right.millisecond);
}

export function ageInYears(now: Date, birthDate: Date, timeZone?: string): number {
    const sign = Math.sign(now.getTime() - birthDate.getTime());
    if (Number.isNaN(sign)) return Number.NaN;
    if (sign === 0) return 0;
    const later = wallClock(now, timeZone);
    const earlier = wallClock(birthDate, timeZone);
    const partial = compareWithinYear(later, earlier) === -sign;
    return sign * (Math.abs(later.year - earlier.year) - (partial ? 1 : 0)) || 0;
}

const two = (value: number): string => String(value).padStart(2, '0');

function calendarYear(year: number): string {
    return String(year > 0 ? year : 1 - year).padStart(4, '0');
}

const RENDERERS: Readonly<Record<CalendarPattern, (clock: WallClock) => string>> = Object.freeze({
    'dd/MM': clock => `${two(clock.day)}/${two(clock.month + 1)}`,
    'dd/MM/yyyy': clock => `${two(clock.day)}/${two(clock.month + 1)}/${calendarYear(clock.year)}`,
    'dd/MM/yyyy HH:mm': clock => `${RENDERERS['dd/MM/yyyy'](clock)} ${RENDERERS['HH:mm'](clock)}`,
    'dd MMM yyyy': clock => `${two(clock.day)} ${MONTH_NAMES.short[clock.month]} ${calendarYear(clock.year)}`,
    'dd MMMM yyyy': clock => `${two(clock.day)} ${MONTH_NAMES.long[clock.month]} ${calendarYear(clock.year)}`,
    'dd MMMM yyyy HH:mm': clock => `${RENDERERS['dd MMMM yyyy'](clock)} ${RENDERERS['HH:mm'](clock)}`,
    'HH:mm': clock => `${two(clock.hour)}:${two(clock.minute)}`,
});

export function formatCalendarDate(date: Date, pattern: CalendarPattern): string {
    if (Number.isNaN(date.getTime())) throw new RangeError('Invalid time value');
    return RENDERERS[pattern](localWallClock(date));
}
