import assert from 'node:assert/strict';
import test from 'node:test';
import { createRedactionSession, type RedactionSessionEntity } from './ai-redaction-session';

const person = (text: string, value: string): RedactionSessionEntity => {
    const start = text.indexOf(value);
    return { type: 'person', start, end: start + value.length, text: value, confidence: 1 };
};
const roles = (redacted: string) => [...redacted.matchAll(/\[\[MF_([A-Z]+)[0-9]+_[a-z2-7]{8}\]\]/gu)].map(match => match[1]);

test('PAZ only when every word of the value comes from the registry names', () => {
    const text = 'Xdata Zsample riferisce che il padre Xlogg Zsample ha avuto un infarto. Il fratello Zsample Qadd sta bene. Firma: Zsample Xdata.';
    const session = createRedactionSession();
    try {
        const prepared = session.prepare({ text, entities: ['Xdata Zsample', 'Xlogg Zsample', 'Zsample Qadd', 'Zsample Xdata'].map(value => person(text, value)),
            knownIdentifiers: { names: ['Xdata', 'Zsample', 'Xdata Zsample'] } });
        assert.deepEqual(roles(prepared.redactedText), ['PAZ', 'PER', 'PER', 'PAZ']);
        assert.match(prepared.redactedText, /il padre \[\[MF_PER1_[a-z2-7]{8}\]\] ha avuto un infarto\. Il fratello \[\[MF_PER2_/u);
        assert.equal(prepared.rehydrate(prepared.redactedText), text);
    } finally { session.close(); }
});

test('a registry surname alone stays PAZ and spelling variants of registry names stay PAZ', () => {
    const text = "La signora ZSAMPLE, detta Xdata D'Ztest-Zsample, vede il dottor Zsample.";
    const session = createRedactionSession();
    try {
        const prepared = session.prepare({ text, entities: [person(text, "Xdata D'Ztest-Zsample")],
            knownIdentifiers: { names: ['Xdata', "D'Ztest", 'Zsample'] } });
        assert.deepEqual(roles(prepared.redactedText), ['PAZ', 'PAZ', 'PAZ']);
    } finally { session.close(); }
});
