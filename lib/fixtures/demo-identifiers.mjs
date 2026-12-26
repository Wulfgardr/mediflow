import examples from './demo-identifier-cases.json' with { type: 'json' };

export function demoIdentifier(index = 0) {
    const example = examples[index - 1];
    if (!example) throw new RangeError('Unknown demonstration case');
    if (example.kind) return example.kind + String(example.sample).padStart(example.width, '0');
    const stem = (example.initials ?? 'ZZZXXX') + (example.date ?? '80A01');
    const place = String(example.place ?? example.sample + 250).padStart(3, '0');
    const lastDigit = example.variant ? 'LMNPQRSTUV'[Number(place[2])] : place[2];
    const body = stem + 'X' + place.slice(0, 2) + lastDigit;
    if (example.partial) return body;
    const odd = 'BAFHJNPRTVCESULDGIMOQKWZYX';
    const check = [...body].reduce((sum, ch, i) => {
        const value = ch.charCodeAt(0) - (ch <= '9' ? 48 : 65);
        return sum + (i % 2 ? value : odd.charCodeAt(value) - 65);
    }, example.offset ?? 0);
    return body + String.fromCharCode(65 + check % 26);
}

function label(index = 0) {
    const sample = demoIdentifier(index);
    const prefix = (examples[index - 1].kind ?? 'CF') + '_TEST_';
    return prefix + String(index).padStart(sample.length - prefix.length, '0');
}

const references = new Map();
for (let index = 1; index <= 14; index++) {
    const card = [4, 5, 7].includes(index);
    const prefix = card ? '80380' : [9, 11, 12, 13].includes(index) ? '000ZZ' : '030ZZ';
    const marker = card ? 'TEAM_TEST_' : 'NRE_TEST_';
    const value = prefix + String(index).padStart(card ? 15 : 10, '0');
    references.set(marker + String(index).padStart(value.length - marker.length, '0'), value);
}

export function expandDemoIdentifiers(text = '') {
    return text.replace(/(?:CF|STP|ENI|NRE|TEAM)_TEST_0*[1-9]\d{0,2}/giu, token => {
        const reference = references.get(token.toUpperCase());
        if (reference) return token === token.toLowerCase() ? reference.toLowerCase() : reference;
        const index = Number(token.split('_').at(-1));
        if (label(index) !== token.toUpperCase()) throw new Error('Malformed demonstration marker');
        const expanded = demoIdentifier(index);
        return token === token.toLowerCase() ? expanded.toLowerCase() : expanded;
    });
}

const markers = new Map(examples.flatMap((item, position) =>
    item ? [[demoIdentifier(position + 1), label(position + 1)]] : []));
for (const [name, reference] of references) markers.set(reference, name);

export function maskDemoIdentifiers(text = '') {
    return text.replace(/[A-Z]{6}[0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{2}X[0-9LMNPQRSTUV]{3}[A-Z]?|(?:STP|ENI)\d{11,14}|\d{3}ZZ\d{10}|80380\d{15}/giu, token => {
        const marker = markers.get(token.toUpperCase());
        if (!marker) return token;
        return /[a-z]/u.test(token) && token === token.toLowerCase() ? marker.toLowerCase() : marker;
    });
}

function splitAt(index = 0, offset = 0, separator = '') {
    const code = demoIdentifier(index);
    return code.slice(0, offset) + separator + code.slice(offset);
}

function wide(text = '') {
    return [...text].map(c => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join('');
}

export function wideIdentifier(index = 0) {
    return wide(demoIdentifier(index));
}

export function ocrIdentifier() {
    const code = [...demoIdentifier(46)];
    code[7] = 'O';
    code[9] = 'I';
    code[13] = 'O';
    return code.join('');
}

const reserve = demoIdentifier(56);
const spaced = demoIdentifier(46);
const acceptance = demoIdentifier(82);
const digits = ['zero', 'uno', 'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove'];
const alphabet = { ...digits, C: 'ci', D: 'di', F: 'effe', M: 'emme', S: 'esse', X: 'ics', Z: 'zeta' };
const spelled = [...spaced].map(char => alphabet[char]);
const card = '1'.padStart(20, '0');
const formats = new Map([
    ['DEMO_CF_CHAT_SPOKEN', spelled.join(' ').replace('otto zero', 'ottanta').replace('uno due', 'dodici')],
    ['DEMO_CF_CHAT_DIGITS', spelled.join(' ')],
    ['DEMO_CF_CHAT_SHORT', spelled.slice(0, 8).join(' ')],
    ['DEMO_CF_CHAT_PREFIX', spelled.slice(0, 6).join(' ')],
    ['DEMO_CF_CHAT_SUFFIX', spelled.slice(6).join(' ')],
    ['DEMO_ID_CHAT_CARD', card.match(/.{4}/gu).join(' ')],
    ['DEMO_ID_CHAT_CARD_WORDS', [...card].map(digit => digits[Number(digit)]).join(' ')],
    ['DEMO_ID_CHAT_NUMBER', '1'.padStart(11, '0')],
    ['DEMO_ID_CHAT_PHONE_WIDE', wide('3'.padEnd(9, '0') + '3')],
    ['DEMO_CF_DOTTED', [...demoIdentifier(48)].join('.')],
    ['DEMO_CF_RESERVE_SPACES', [...demoIdentifier(49)].join(' ')],
    ['DEMO_CF_UNDERSCORES', [reserve.slice(0, 6), reserve.slice(6, 8), reserve[8],
        reserve.slice(9, 11), reserve[11], reserve.slice(12, 15), reserve[15]].join('_')],
    ['DEMO_CF_WRAP_FOUR', splitAt(61, 4, '\n')],
    ['DEMO_CF_WRAP_TWELVE', splitAt(58, 12, '\n')],
    ['DEMO_CF_WRAP_THIRTEEN', splitAt(59, 13, '\n')],
    ['DEMO_CF_ACCEPTANCE_SPACES', [...acceptance].join(' ')],
    ['DEMO_CF_ACCEPTANCE_WRAP', splitAt(82, 11, '\n')],
    ['DEMO_CF_ACCEPTANCE_ZERO_WIDTH', splitAt(82, 8, '\u200B')],
    ['DEMO_CF_SCAN_DAY', acceptance.slice(0, 10) + 'Z' + acceptance.slice(11)],
    ['DEMO_CF_SCAN_PLACE', acceptance.slice(0, 14) + 'O' + acceptance[15]],
    ['DEMO_CF_SCAN', ocrIdentifier()],
    ['DEMO_CF_CHAT_SPACES', [...spaced].join(' ')],
    ['DEMO_CF_CHAT_BLOCKS', [spaced.slice(0, 3), spaced.slice(3, 6), spaced.slice(6, 8),
        spaced.slice(8, 11), spaced.slice(11, 15), spaced[15]].join(' ')],
    ['DEMO_CF_CHAT_ZERO_WIDTH', splitAt(46, 6, '\u200B')],
    ['DEMO_CF_CHAT_WIDE', wideIdentifier(46)],
    ['DEMO_CF_CHAT_WRAP', splitAt(46, 8, '\n')],
]);

export function expandDemoCorpus(json = '') {
    const expanded = expandDemoIdentifiers(json).replaceAll('DEMO_CF_CHAT_FIRST', spaced.slice(0, 8))
        .replaceAll('DEMO_CF_CHAT_LAST', spaced.slice(8))
        .replaceAll('DEMO_CF_CHAT_INITIALS', spaced.slice(0, 6));
    return expanded.replace(/DEMO_(?:CF|ID)_[A-Z_]+/gu, marker => {
        const sample = formats.get(marker);
        if (!sample) throw new Error('Unknown formatted demonstration case');
        return JSON.stringify(sample).slice(1, -1);
    });
}

export function maskDemoCorpus(json = '') {
    let masked = json;
    for (const [marker, sample] of formats) {
        masked = masked.replaceAll(JSON.stringify(sample).slice(1, -1), marker);
    }
    return maskDemoIdentifiers(masked).replaceAll(spaced.slice(0, 8), 'DEMO_CF_CHAT_FIRST')
        .replaceAll(spaced.slice(8), 'DEMO_CF_CHAT_LAST').replaceAll(spaced.slice(0, 6), 'DEMO_CF_CHAT_INITIALS');
}
