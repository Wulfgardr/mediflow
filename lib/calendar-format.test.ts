import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { CALENDAR_PATTERNS, ageInYears, formatCalendarDate } from './calendar-format.ts';

process.env.TZ = 'Europe/Rome';

const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? 20261208);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 2000);
const options = { seed: SEED, numRuns: NUM_RUNS };

const MIN = Date.UTC(1900, 0, 1);
const MAX = Date.UTC(2100, 11, 31, 23, 59, 59, 999);
const HOUR = 3_600_000;
const instant = fc.integer({ min: MIN, max: MAX });
const ZONES = ['UTC', 'Europe/Rome', 'America/New_York', 'America/St_Johns', 'Asia/Kathmandu', 'Australia/Lord_Howe',
    'Pacific/Apia', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Europe/Dublin', 'Africa/Casablanca'];
const zone = fc.constantFrom(undefined, ...ZONES);

const MONTHS_LONG = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre',
    'ottobre', 'novembre', 'dicembre'];
const MONTHS_SHORT = ['gen', 'feb', 'mar', 'apr', 'mag', 'giu', 'lug', 'ago', 'set', 'ott', 'nov', 'dic'];

test('Feb 29 births, exact birthdays and the DST changes keep the full-years age', () => {
    const born = new Date(2004, 1, 29);
    assert.equal(ageInYears(new Date(2025, 1, 28, 23, 59, 59, 999), born), 20);
    assert.equal(ageInYears(new Date(2025, 2, 1), born), 21);
    assert.equal(ageInYears(new Date(2028, 1, 29), born), 24);
    assert.equal(ageInYears(new Date(2026, 8, 5), new Date(1946, 8, 5)), 80);
    assert.equal(ageInYears(new Date(2026, 8, 4, 23, 59, 59, 999), new Date(1946, 8, 5)), 79);
    assert.equal(ageInYears(new Date('2026-03-29T01:30:00Z'), new Date('2008-03-29T01:30:00Z')), 18);
    assert.equal(ageInYears(new Date('2026-10-25T00:30:00Z'), new Date('2008-10-25T01:30:00Z')), 17);
    assert.equal(ageInYears(new Date('2026-03-08T23:30:00Z'), new Date('2008-03-09T00:00:00Z'), 'America/New_York'), 18);
    assert.equal(ageInYears(new Date('2026-03-08T23:30:00Z'), new Date('2008-03-09T00:00:00Z'), 'UTC'), 17);
    assert.equal(ageInYears(new Date('1934-04-14T19:02:45.764Z'), new Date('1914-04-14T19:27:06.764Z'), 'Europe/Dublin'), 20);
    assert.equal(ageInYears(new Date(2026, 0, 1), new Date(2026, 0, 1)), 0);
    assert.ok(Object.is(ageInYears(new Date(2026, 0, 2), new Date(2026, 0, 1)), 0));
    assert.ok(Object.is(ageInYears(new Date(2026, 0, 1), new Date(2026, 0, 2)), 0));
    assert.ok(Number.isNaN(ageInYears(new Date(Number.NaN), born)));
    assert.ok(Number.isNaN(ageInYears(born, new Date(Number.NaN), 'UTC')));
});

test('age is antisymmetric, bounded by the calendar-year difference and monotonic in the observation instant', () => {
    fc.assert(fc.property(instant, instant, fc.nat({ max: 400 * 24 * HOUR }), zone, (now, birth, step, timeZone) => {
        const age = ageInYears(new Date(now), new Date(birth), timeZone);
        assert.ok(Object.is(ageInYears(new Date(birth), new Date(now), timeZone), age === 0 ? 0 : -age));
        assert.ok(Number.isInteger(age));
        const yearOf = (value: number) => Number(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(value));
        const span = Math.abs(yearOf(now) - yearOf(birth));
        assert.ok(Math.abs(age) === span || Math.abs(age) === span - 1);
        if (now >= birth) assert.ok(ageInYears(new Date(now + step), new Date(birth), timeZone) >= age);
    }), options);
});

test('in UTC the age rises exactly at each anniversary instant', () => {
    const anniversary = fc.tuple(instant, fc.integer({ min: 1, max: 120 }))
        .map(([birth, years]) => {
            const born = new Date(birth);
            const due = new Date(birth);
            due.setUTCFullYear(born.getUTCFullYear() + years);
            return { birth, years, due: due.getTime(), exact: due.getUTCDate() === born.getUTCDate() };
        })
        .filter(({ due, exact }) => exact && due <= MAX);
    fc.assert(fc.property(anniversary, ({ birth, years, due }) => {
        assert.equal(ageInYears(new Date(due), new Date(birth), 'UTC'), years);
        assert.equal(ageInYears(new Date(due - 1), new Date(birth), 'UTC'), years - 1);
    }), options);
});

test('a fixed-offset zone equals UTC shifted by the same offset', () => {
    fc.assert(fc.property(instant, instant, fc.integer({ min: -12, max: 14 }), (now, birth, offset) => {
        const name = offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
        assert.equal(ageInYears(new Date(now), new Date(birth), name),
            ageInYears(new Date(now + offset * HOUR), new Date(birth + offset * HOUR), 'UTC'));
    }), options);
});

test('every Italian pattern renders the local calendar fields and round-trips the day', () => {
    fc.assert(fc.property(instant, value => {
        const date = new Date(value);
        const day = String(date.getDate()).padStart(2, '0');
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const year = String(date.getFullYear());
        const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
        const long = `${day} ${MONTHS_LONG[date.getMonth()]} ${year}`;
        assert.deepEqual(CALENDAR_PATTERNS.map(pattern => formatCalendarDate(date, pattern)), [
            `${day}/${month}`, `${day}/${month}/${year}`, `${day}/${month}/${year} ${time}`,
            `${day} ${MONTHS_SHORT[date.getMonth()]} ${year}`, long, `${long} ${time}`, time,
        ]);
        const [shownDay, shownMonth, shownYear] = formatCalendarDate(date, 'dd/MM/yyyy').split('/').map(Number);
        const parsed = new Date(shownYear, shownMonth - 1, shownDay);
        assert.equal(parsed.toDateString(), date.toDateString());
    }), options);
});

test('formatting an invalid date fails like the previous library instead of printing a wrong day', () => {
    for (const pattern of CALENDAR_PATTERNS) {
        assert.throws(() => formatCalendarDate(new Date(Number.NaN), pattern), RangeError);
    }
    assert.equal(formatCalendarDate(new Date(2024, 1, 29, 0, 5), 'dd MMMM yyyy HH:mm'), '29 febbraio 2024 00:05');
    assert.equal(formatCalendarDate(new Date(2026, 9, 25, 2, 30), 'dd MMM yyyy'), '25 ott 2026');
});
