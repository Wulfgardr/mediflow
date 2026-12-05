type Range = Readonly<{ start: number; end: number }>;

const determiner = String.raw`(?:(?:il|lo|la|i|gli|le|un|uno|una|del|dello|della|dei|degli|delle|al|allo|alla|ai|agli|alle|dal|dallo|dalla|dai|dagli|dalle|col|coi|con|di|da|a)\s+|(?:l|un|dell|all|dall|nell|sull)['’]\s*)`;
const possessive = String.raw`(?:(?:suo|sua|suoi|sue|mio|mia|miei|mie|tuo|tua|tuoi|tue|loro|nostro|nostra|nostri|nostre|vostro|vostra|vostri|vostre)\s+)`;
const ordinal = String.raw`(?:(?:unic|prim|second|ultim|altr)[oaie]\s+)`;
const kinshipRoot = String.raw`(?:padr[ei]|madr[ei]|genitor[ei]|papà|babbo|mamm[ae]|figli[oae]?|figliastr[oaie]|fratell[oi]|sorell[ae]|marit[oi]|mogli[e]?|coniug[ei]|bisnonn[oaie]|nonn[oaie]|zi[oaie]|pronipot[ei]|nipot[ei]|cugin[oaie]|compagn[oaie]|conviventi?|partner|caregivers?|badant[ei]|suocer[oaie]|cognat[oaie]|gener[oi]|nuor[ae]|patrigno|matrigna)`;
const qualifier = String.raw`(?:\s+(matern[oaie]|patern[oaie]|biologic[oaie]|adottiv[oaie]|maggiore|minore|gemell[oaie]|convivente|di\s+riferimento)(?![\p{L}\p{N}]))?`;
const phrase = new RegExp(String.raw`((?:${determiner})?(?:${possessive})?(?:${ordinal})?(?:ex[\s-]+)?)(${kinshipRoot})(?![\p{L}\p{N}'’])${qualifier}`, 'iuy');
const separator = /[\s,;:()[\]\-–—/]*/uy;
const conjunction = /(?:e|ed|o|oppure)\s+/iuy;
const trailingPhrase = new RegExp(String.raw`(?<![\p{L}\p{N}'’])(?:${determiner})?(?:${possessive})?(?:${ordinal})?(${kinshipRoot})(?![\p{L}\p{N}'’])${qualifier}[\s,;:().\[\]\-–—/]*$`, 'iu');
const lowercase = (word: string | undefined) => !word || word === word.toLowerCase();
const clauseStart = /(?:^|[.;:!?\n\r(•*\-–—])[ \t]*$/u;

function consumeLeading(raw: string, capitalizedAllowed: boolean): number {
    let cursor = 0, consumed = 0;
    for (;;) {
        separator.lastIndex = cursor;
        cursor += separator.exec(raw)![0].length;
        if (consumed > 0) {
            conjunction.lastIndex = cursor;
            const joined = conjunction.exec(raw);
            if (joined) cursor += joined[0].length;
        }
        phrase.lastIndex = cursor;
        const match = phrase.exec(raw);
        if (!match || !(match[1] || capitalizedAllowed || match[2] === match[2].toLowerCase())) return consumed;
        cursor += lowercase(match[3]) ? match[0].length : match[0].slice(0, match[0].lastIndexOf(match[3])).trimEnd().length;
        separator.lastIndex = cursor;
        consumed = cursor + separator.exec(raw)![0].length;
        cursor = consumed;
    }
}

/** A kinship word is a role, not an identifier: it stays readable so a clinical fact
 * keeps its owner. Only the name next to it remains a person span. */
export function withoutKinship(text: string, span: Range): Range | null {
    const raw = text.slice(span.start, span.end);
    if (consumeLeading(raw, clauseStart.test(text.slice(0, span.start))) === raw.length) return null;
    const start = consumeLeading(raw, false);
    let end = raw.length;
    for (let tail = trailingPhrase.exec(raw.slice(start, end)); tail && lowercase(tail[1]) && lowercase(tail[2]) && tail.index > 0;
        tail = trailingPhrase.exec(raw.slice(start, end))) end = start + tail.index;
    while (end > start && /[\s,;:([\-–—/]/u.test(raw[end - 1])) end -= 1;
    if (!/[\p{L}\p{N}]/u.test(raw.slice(start, end))) return null;
    return { start: span.start + start, end: span.start + end };
}
