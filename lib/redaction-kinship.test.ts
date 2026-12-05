import assert from 'node:assert/strict';
import test from 'node:test';
import { createRedactionSession, type RedactionSessionEntity } from './ai-redaction-session';

const person = (text: string, value: string, from = 0): RedactionSessionEntity => {
    const start = text.indexOf(value, from);
    assert.ok(start >= 0, value);
    return { type: 'person', start, end: start + value.length, text: value, confidence: 0.9 };
};

function redact(text: string, values: readonly (string | [string, number])[]): string {
    const session = createRedactionSession();
    try {
        const prepared = session.prepare({ text, entities: values.map(value => typeof value === 'string' ? person(text, value) : person(text, ...value)) });
        assert.equal(prepared.rehydrate(prepared.redactedText), text);
        return prepared.redactedText;
    } finally { session.close(); }
}

const placeholder = String.raw`\[\[MF_PER[0-9]+_[a-z2-7]{8}\]\]`;

test('the synthetic bench sentence keeps «padre» and «madre» readable and hides the mother’s name', () => {
    const text = 'Il padre ha una calcolosi renale; la madre, Maria Rossi, riferisce dolore lombare.';
    const redacted = redact(text, ['padre', 'madre, Maria Rossi']);
    assert.match(redacted, new RegExp(`^Il padre ha una calcolosi renale; la madre, ${placeholder}, riferisce dolore lombare\\.$`, 'u'));
    assert.doesNotMatch(redacted, /Maria|Rossi/u);
});

const kinship: readonly (readonly [string, string, string])[] = [
    ['padre', 'il padre', 'i padri'], ['madre', 'la madre', 'le madri'], ['figlio', 'il figlio', 'i figli'], ['figlia', 'la figlia', 'le figlie'],
    ['fratello', 'il fratello', 'i fratelli'], ['sorella', 'la sorella', 'le sorelle'], ['marito', 'il marito', 'i mariti'],
    ['moglie', 'la moglie', 'le mogli'], ['coniuge', "l'ex coniuge", 'i coniugi'], ['nonno', 'il nonno paterno', 'i nonni'],
    ['nonna', 'la nonna', 'le nonne'], ['zio', 'lo zio', 'gli zii'], ['zia', 'la zia materna', 'le zie'], ['nipote', "l'unico nipote", 'i nipoti'],
    ['cugino', 'il cugino', 'i cugini'], ['cugina', 'la cugina', 'le cugine'], ['compagno', 'il compagno', 'i compagni'],
    ['compagna', 'la compagna', 'le compagne'], ['caregiver', 'il caregiver', 'i caregiver'], ['badante', 'la badante', 'le badanti'],
];

for (const [word, singular, plural] of kinship) {
    test(`«${word}» stays readable alone, with an article, in the plural and before a name`, () => {
        for (const value of [word, singular, plural]) {
            const text = `Riferisce che ${value} ha una calcolosi renale.`;
            assert.equal(redact(text, [value]), text, value);
        }
        const named = `${singular} Carla Verdi`;
        const text = `Riferisce che ${named} ha una calcolosi renale.`;
        assert.match(redact(text, [named]), new RegExp(`^Riferisce che ${singular} ${placeholder} ha una calcolosi renale\\.$`, 'u'), named);
    });
}

test('a family-history list keeps every capitalized role at the start of its line', () => {
    const text = 'Anamnesi familiare:\nPadre: calcolosi renale.\nMadre: ipertensione arteriosa.\n- Sorella maggiore: asma.';
    assert.equal(redact(text, ['Padre', 'Madre', 'Sorella maggiore']), text);
});

test('the name keeps its placeholder when the role follows it or a possessive precedes the role', () => {
    const text = 'Presente Carla Verdi (figlia). Accompagnata da sua moglie Anna Neri e dal caregiver di riferimento Luca Bassi.';
    const redacted = redact(text, ['Carla Verdi (figlia)', 'sua moglie Anna Neri', 'caregiver di riferimento Luca Bassi']);
    assert.match(redacted, new RegExp(`^Presente ${placeholder} \\(figlia\\)\\. Accompagnata da sua moglie ${placeholder} e dal caregiver di riferimento ${placeholder}\\.$`, 'u'));
    assert.doesNotMatch(redacted, /Carla|Verdi|Anna|Neri|Luca|Bassi/u);
});

test('a capitalized word that can be a surname stays hidden outside a role position', () => {
    for (const [text, value] of [
        ['Visitato insieme a Nipote che riferisce tosse.', 'Nipote'],
        ['Elenco presenti: Nipote Giovanni, Sorella Marco.', 'Nipote Giovanni'],
        ['Accompagnato da Giovanni Nipote.', 'Giovanni Nipote'],
        ['Padre Mario Bianchi riferisce dolore.', 'Padre Mario Bianchi'],
    ] as const) {
        assert.match(redact(text, [value]), new RegExp(`^${text.slice(0, text.indexOf(value)).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}${placeholder}`, 'u'), value);
    }
});

test('kinship handling never touches entities of other types', () => {
    const text = 'Recapito della madre: via Padre Reginaldo 12, Milano.';
    const start = text.indexOf('via Padre');
    const session = createRedactionSession();
    try {
        const prepared = session.prepare({ text, entities: [{ type: 'address', start, end: start + 'via Padre Reginaldo 12'.length, text: 'via Padre Reginaldo 12', confidence: 0.9 }] });
        assert.doesNotMatch(prepared.redactedText, /Padre|Reginaldo/u);
    } finally { session.close(); }
});

test('a capitalized surname that looks like a qualifier stays hidden after the role', () => {
    const text = 'Accompagnata dalla figlia Maggiore e da sua madre Gemelli, che riferisce cefalea.';
    const redacted = redact(text, ['figlia Maggiore', 'sua madre Gemelli']);
    assert.match(redacted, new RegExp(`^Accompagnata dalla figlia ${placeholder} e da sua madre ${placeholder}, che riferisce cefalea\\.$`, 'u'));
    assert.doesNotMatch(redacted, /Maggiore|Gemelli/u);
});

test('a declared identity field is replaced whole, role included', () => {
    for (const value of ['madre', 'la madre Maria Rossi']) {
        const session = createRedactionSession();
        try {
            const prepared = session.prepare({ text: value, entities: [person(value, value)] }, 'declared');
            assert.match(prepared.redactedText, new RegExp(`^${placeholder}$`, 'u'), value);
        } finally { session.close(); }
    }
});
