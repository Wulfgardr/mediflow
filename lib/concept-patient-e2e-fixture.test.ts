import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { romeStamp } from '../e2e/fixtures/concept-patient';
import { clinicalDayInRome } from './clinical-date';

const initialZone = process.env.TZ;
afterEach(() => {
    if (initialZone === undefined) delete process.env.TZ;
    else process.env.TZ = initialZone;
});

const elapsedDays = (date: Date, now: Date) =>
    (Date.parse(clinicalDayInRome(now)) - Date.parse(clinicalDayInRome(date))) / 86_400_000;

function runnerLocalStamp(days: number, hour: number, now: Date) {
    const date = new Date(now);
    date.setDate(date.getDate() - days);
    date.setHours(hour, 0, 0, 0);
    return date;
}

test('Il calcolo nel fuso del runner aggiunge un giorno dopo la mezzanotte di Roma', () => {
    process.env.TZ = 'UTC';
    for (const instant of ['2027-01-01T23:42:00Z', '2027-07-01T22:30:00Z']) {
        const now = new Date(instant);
        assert.equal(elapsedDays(runnerLocalStamp(15, 9, now), now), 16, instant);
        assert.equal(elapsedDays(romeStamp(15, 9, now), now), 15, instant);
    }
});

for (const zone of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo', 'Europe/Rome']) {
    test(`Gli istanti della fixture rispettano il giorno clinico con TZ=${zone}`, () => {
        process.env.TZ = zone;
        assert.equal(new Intl.DateTimeFormat().resolvedOptions().timeZone, zone);
        const romeHour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', hour: '2-digit', hourCycle: 'h23' });
        for (const day of ['2027-01-01', '2027-01-02', '2027-03-27', '2027-03-28', '2027-04-12', '2027-07-01', '2027-10-30', '2027-10-31', '2027-11-15', '2027-12-31']) {
            for (const time of ['00:15', '00:59', '01:00', '12:00', '21:59', '22:30', '23:42']) {
                const now = new Date(`${day}T${time}:00Z`);
                for (const days of [0, 1, 7, 9, 15, 22, 130]) {
                    for (let hour = 0; hour < 24; hour++) {
                        const stamp = romeStamp(days, hour, now);
                        const label = `${now.toISOString()} -${days} ${hour}:00`;
                        assert.equal(elapsedDays(stamp, now), days, label);
                        if (hour >= 3) assert.equal(Number(romeHour.format(stamp)), hour, label);
                    }
                }
            }
        }
    });
}
