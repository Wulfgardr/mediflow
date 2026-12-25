import lexicon from '../native/contracts/clinical-context-lexicon.json' with { type: 'json' };
import { ANY_RELATIVE, clinicalTokens, hasNegation, hasSuspension, headingQualifiers, negationCues, visitNegation } from './domain/documents/clinical-context-lexicon';
import { dictatedTherapy, therapyEvidence } from './domain/documents/therapy-evidence';
import { doubtfulDiagnosis } from './domain/documents/dossier-import';
import { isDictation } from './clinical-attestation';
import { comparable, literalQuote, normalized, reviewAgentFact } from './agent-visit-facts';

const STATUS_UNCLEAR = 'Verifica lo stato della terapia nella fonte.', UNHEARD = 'Il passaggio citato non si trova nella trascrizione: controlla a chi si riferisce.';
const unreadable = '…'.repeat(801), added = '\u00a0', cuts = new RegExp(`^…${added}|${added}…$`, 'gu'), readable = 40;
const following = (source: string, end: number) => source.slice(end, end + 160).match(/^\s*[^.!?\n]*[.!?]?/u)![0];
const sentenceEnd = /[.!?](?=\s)/gu;
const heardDoubts = { subject: ['Nel dettato', 'Controlla a chi si riferisce.'], negation: ['Nel dettato c’è una negazione', 'Controlla se riguarda questa voce.'] } as const;
const rewritten: Record<string, string> = { '→': '->', '←': '<-', '↔': '<->', '≥': '>=', '≤': '<=', '≠': '!=', '≈': '~', '\u2014': '-', '–': '-', '−': '-', '“': '"', '”': '"',
    'α': 'alfa', 'β': 'beta', 'γ': 'gamma', 'δ': 'delta', 'Δ': 'delta', 'μ': 'u', '✓': 'OK', '✔': 'OK', '✗': 'NO', '✘': 'NO' };
const spaced = (value: string) => value.replace(/\r\n?/gu, '\n').replace(/[^\S\n]+/gu, ' ').replace(/ ?\n ?/gu, '\n');
const dictated = (value: string) => spaced(comparable(value.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\P{ASCII}/gu, sign => rewritten[sign] ?? sign))).replace(/\.{2,}/gu, '…').replace(/(?<!\p{L})(prof|ing|avv|dott|dr|sigg?|n)\. /giu, '$1 ');
const printed = (value: string) => spaced(value.normalize('NFC').replace(/\p{Cf}/gu, ''));
const closing = [/^ /u, /^[.,;:!?…)»"]* /u], contains = (text: string, whole: string, parts = ` ${text} `.split([text, whole][Math.sign(whole.length)]!)) => parts.slice(1).some((part, at) => parts[at]!.endsWith(' ') && closing[Number(/[\p{L}\p{N}]$/u.test(whole))]!.test(part));
const saying = (texts: string[], text = printed(texts.join('\n\n')).replace(/\n+/gu, ' ')) => (row: string) => contains(text, row);

const headingStart = /^[ \t]*(?:#{1,6}[ \t]*)?([\p{L}][\p{L}\p{M} \t'’()/.-]*):/u;
const nearby = String.raw`(?:(?:accompagnat|assistit)[oa]\s+da(?:l|lla|llo)?|(?:vive|abita)\s+con(?:\s+(?:il|la|i|le))?)\s+`;
const otherPerson = new RegExp(String.raw`${ANY_RELATIVE.source}|\b(?:un terzo|il vicino(?!\s+al)|la vicina(?!\s+al)|vicin[oa] di casa|collega|coinquilin[oa]|familiarità|in famiglia)\b`, 'iu');
const person = String.raw`(?:${otherPerson.source}|(?<!\p{L})(?:papà|${lexicon.family.join('|').replaceAll('*', String.raw`\p{L}*`)}|partner|fidanzat[oa]|nuora|genero)(?!\p{L}))`;
const verb = String.raw`(?:è|era|sono|ha|ho|aveva|sta|prende|assume|usa|continua|prosegue|presenta|soffre|riferisce|risulta|porta|dice|vive|abita|lavora|dorme|cammina|mangia|viene|segue|aiuta|assiste|prescrivo|richiedo|programmo|confermo)(?!\p{L})`;
const unfinished = String.raw`(?<!\p{L})(?:${person}|non|nega|senza|nessun|(?<!: ?)nessun[oa]|mai|più|mica|né|neanche|nemmeno|neppure|rifiut\p{L}*|smentisce|ancora|anche|ed?|o|ma|che|se|il|lo|la|i|gli|le|una?|di|ad?|in|con|per|tra|fra|su|(?:d[ae]|a|ne|su|co)(?:l|llo|lla|i|gli|lle)|da|esclus[oaie]|esclud[eo]|negat[oaie]|assenza|(?<![^\n])(?:no|sospes[oaie])|avuto|stat[oa]|affett[oa]|propri[aeio]|su[oae]|suoi|h[ao] (?:preso|assunto|usato|sospeso|smesso|interrotto|iniziato)|${verb})`;
const title = String.raw`[\p{L} '(),/.-]+`;
const patient = String.raw`(?:(?:il|la) paziente|l' ?assistit[oa]|(?:il |la )?nostr[oa] assistit[oa])(?!\p{L})`;
const lowercaseLine = /(?<=[^.!?:\n])\n+(?=\p{Ll})/gu;
const unfinishedLine = new RegExp(String.raw`(?<=${unfinished}…?|'|(?<!^${title}):)\n+|(?<=[,;…(-])\n+(?!${patient})`, 'gimu');
const titledRow = new RegExp(String.raw`(?<=^(?!(?:(?:il|la) )?${person})${title}:.+)\n+(?=${title}:)`, 'gimu');
const anyPerson = new RegExp(person, 'iu');
const possessive = /(?<!\p{L})(?:propri[aeio]|su[oae]|suoi|mi[ao]|sé|l[eu]i stess[oa]|anche|pure|l[eu]i|a sua volta)(?!\p{L})/iu;
const unfinishedSubject = new RegExp(String.raw`(?<!anamnesi |${nearby})(?!familiarità)${person}(?:(?!(?<!\p{L}|\bche (?:\p{L}{2,3} )?)${verb}|\n+${patient})(?:[^.!?\r]|\.(?=[\p{L}\p{N}])))*`, 'giu');
const patientSentence = new RegExp(String.raw`(?<=[.!?]|(?<!${unfinished})…) (?=${patient})`, 'giu');
const minorFindings = ['febbre', 'dolor[ei]', 'tosse', 'dispnea', 'nausea', 'vomito', 'cefalea', 'vertigin[ei]', 'edem[ai]', 'mialgi[ae]', 'prurito', 'palpitazion[ei]', 'diarrea', 'stipsi', 'ipoglicemi[ae]',
    'effett[oi] collateral[ei]', 'disturb[oi]', 'sintom[oi]', 'cadut[ae]', 'sanguinament[oi]', 'segni di infezione', 'fuma', 'beve', 'mai fumato'];

const completeLine = new RegExp(String.raw`^(?:(?:${nearby}|presente (?:la|il) |ha (?:due|tre|quattro) )${person})$`, 'iu');
const interrupted = /\b(?:che|niente|nulla|non|neg\w*|senza|nessun\w*|mai|mica|sment\w*|rifiut\w*|esclus\w*|assenza)\b/iu;
const change = /\b(?:anzi|corregg\w*|sostitui\w*|to(?:l[gt]|gl)\w*|sme[st]\w*|(?:passo|passiamo) a|fino a\w*|lo (?!toller|rived|ricontroll|riveng)\p{L}+|la (?!rived|ricontroll)\p{L}+(?:o|iamo)|l'h\w+)(?!\p{L})/iu;
const namedDrug = /^(?:sospes[ao]|interrott[ao]|smess[ao]) (?:il |la |l')?([\p{L}-]+(?:pril|sartan|statina|ololo|formina|prazolo|aspirina))[.!?]?$/iu;
const ownPredicate = new RegExp(String.raw`^(?:(?:il|la|i|le) )?${person} ${verb} `, 'iu');
const participle = /(?<!\p{L})(?!rinnovat|riconosciut|rilasciat|ottenut|confermat|concess)\p{L}+(?:at|it|ut|lt|ss|tt|rs|es)[oaie](?!\p{L})/iu;
const closed = String.raw`(?:scad(?:uto|uta)|(?:decadut|revocat|cessat|terminat|finit|pers|tolt|annullat|ritirat|sospes|respint|negat)[oa]|non (?:è )?(?:più )?(?:attiva|valida))(?!\p{L})`;
const lapsed = new RegExp(String.raw`(?<!\p{L})${closed}`, 'iu'), lapsing = /(?<!\p{L})(?:aveva|scad(?:e|eva)|fino a\w*)(?!\p{L})/iu;
const closingRemark = new RegExp(String.raw`^[\s,;:.]*(?:(?:è|stat[oa]|risulta|ma|e|poi|ormai|già|oggi|ora) )*${closed}`, 'iu');
const numeral = String.raw`(?:\d|(?<!\p{L})(?:mezz[oa]|due|tre|quattro|cinque|sei|sette|otto|nove|dieci|dodici|quindici|\p{L}*(?:venti|trenta|quaranta|cinquanta|cento|mila))(?!\p{L}))`;
const rectified = /(?<!\p{L})(?:anzi|corregg\w*)(?!\p{L})/iu;
const adjusted = new RegExp(String.raw`${rectified.source}|(?<!\p{L})(?:passo|passiamo|port\p{L}+|aument\p{L}*|raddoppi\p{L}*|dimezz\p{L}*|ridu\p{L}+|scal\p{L}+|sal\p{L}+) (?:a|fino a) ${numeral}(?![\d.,]* ?\p{L}* (?:il |lo |la |l')(?!mattina|sera|notte|colazione)\p{L}{5})`, 'iu');
const restated = /\d ?(?:m?c?g|milligramm|microgramm|gramm|gocc|compress|cp|ml|ui|unità)/iu;
const units: Record<string, string> = { milligramm: 'mg', microgramm: 'mcg', gramm: 'g' };
const dose = (value: string) => normalized(value).replace(/[µμ]g/gu, 'mcg').replace(/(?<!\p{L})(milligramm|microgramm|gramm)[oi](?!\p{L})/gu, (_, unit: string) => units[unit]!).replace(/[.,;:](?!\d)/gu, ' ').replace(/(?<=\d)(?=\p{L})/gu, ' ').replace(/\s+/gu, ' ').trim();

const overdue = /(?<!\p{L})(?:scadut|revocat|decadut)[oa](?!\p{L})/iu;

const unaccented = (value: string) => value.replace(/[À-ɏ]/gu, letter => letter.normalize('NFD')[0]!), capitals = [['lf', 'Α'], ['bt', 'Β'], ['gm', 'Γ']] as const, once = (value: string) => value.replace(/(\p{L})\1+/gu, '$1');
const skipped = String.raw`[^b-df-gj-np-tv-z\d]{0,12}`, sound = (sign: string) => String.raw`${sign}(?:[^a-z\d]{0,12}${sign}){0,2}`, sequence = (sounds: string) => [...sounds].map(sound).join(skipped), gap = String.raw`(?:\s{0,2}[.-])?\s{0,2}`;
const spelled = (word: string, root = word.replace(/^(\p{L}{2})h?[aeiou]$/u, '$1').replace(/^(\p{L}{3,}?)[hi]?[aeiou]$/u, '$1')) => `(?:${once(root).replace(/\p{L}/gu, '$&{1,3}')}${['[hi]?[aeiou]', ''][Number(root === word)]!}|${[...once(word)].map(letter => `${letter}(?:${gap}${letter}){0,2}`).join(gap)}\\d*${['', String.raw`|${[...root].join(String.raw`(?:\s{0,2}-\s{0,2})?`)}[\p{L}\p{N}]*`][Number(root.length > 2)]!})`;
const naming = (name: string, plain = unaccented(dictated(name.toLowerCase())), sounds = once(plain.replace(/[^\p{L}\p{N}]/gu, '')).replace(/[aeiouh]/gu, '')) => new RegExp(String.raw`(?<![\p{L}\p{N}])` + [
    [...plain.matchAll(/\p{L}+|\p{N}+/gu)].map(([word]) => spelled(word)).join(String.raw`[^\p{L}\p{N}]*`) + String.raw`(?![\p{L}\p{N}])`,
    '[aeiouh]*' + capitals.reduce((pattern, [pair, sign]) => pattern.replaceAll(sequence(pair), all => `(?:${all}|${sign})`), sequence(sounds))][Number([sounds.length > 3, /alfa|beta|gamma/u.test(plain)].some(Boolean))]!, 'giu');
const reportsDose = (source: string, value: string) => new RegExp(String.raw`(?<!\p{L}|\p{N}|\p{N}[.,])${dose(value).replace(/[.*+?^${}()|[\]\\/]/gu, String.raw`\$&`)}(?!\p{L}|\p{N})`, 'u').test(dose(source));

function spokenLines(text: string): string {
    return text.replace(/^[^\n]+(?=\n+\p{Lu})/gmu, line => completeLine.test(line) ? line + '\r' : line)
        .replace(/^(?:ANAMNESI [\p{Lu} ]+|[Aa]namnesi familiare)(?=\n)/gmu, '\r$&\r')
        .replace(titledRow, '\r').replace(lowercaseLine, '\t').replace(unfinishedLine, '\t')
        .replace(unfinishedSubject, subject => subject.replace(/\n+/gu, '\t')).replace(/\r\n*|(?<=:)\n+/gu, '\n').replace(patientSentence, '\n')
        .replace(/(?<![^.!?\n])[^.!?\n]+\n+/gu, line => interrupted.test(line) && !/:\n/u.test(line) ? line.trimEnd() + '\t' : line);
}

const next = '(?:[,;:] (?:(?:e|ma|però) )?| (?:e|ma|però) )';
const resumes = new RegExp(String.raw`^(?:$|[.!?]|\n|${next}(?:${patient} )?${verb})`, 'iu');
const spokenDenial = /(?<!\p{L})(?:mai|mica|né|neanche|nemmeno|neppure|rifiut\p{L}*|smenti\p{L}*|fals[oa]|priv[oa] di|indenne|niente|nulla|anzi|macché|cancella|scus[ai]|corregg\p{L}*|error[ei])(?!\p{L})/iu;

function minorDenials(voice: string) {
    const finding = `(?:${minorFindings.filter(name => !voice.includes(name.split(/[[ ]/u)[0]!)).join('|')})(?: (?:toracic|addominal)[aeio])?`;
    const denial = String.raw`(?:(?:nega|senza|nessun[oa]?|non(?: (?:ha|riferisce|lamenta|accusa|presenta))?) ${finding}(?: (?:né|e|o) ${finding})*|nega altre allergie|non ha avuto altri episodi|mai fumato${voice.includes('esenzione') ? '|non ancora scadut[oa]' : ''})(?!\p{L})`;
    const chain = new RegExp(String.raw`(?<!\p{L})${denial}(?:${next}${denial})*`, 'giu');
    return (text: string, pad = false) => text.replace(chain, (match, at) => resumes.test(text.slice(at + match.length)) ? ' '.repeat(pad ? match.length : 1) : match);
}

function spokenContext(prefix: string, hit: string, suffix: string, after: string, voice: string, name: string, contexts: Map<string, ReturnType<typeof headingQualifiers>>) {
    const clean = minorDenials(voice), at = prefix.length, before = at + Math.max(0, hit.toLowerCase().indexOf(name.toLowerCase()));
    const retracts = (part: string) => {
        const reply = clean(part).trim(), other = namedDrug.exec(reply)?.[1]?.toLowerCase(), count = clinicalTokens(reply).length;
        if (other && !voice.includes(other) || count > 7) return '';
        if ([hasNegation(reply), hasSuspension(reply), change.test(reply), spokenDenial.test(reply), participle.test(reply) && /^(?:è )?\p{L}+[.!?]?$/iu.test(reply)].some(Boolean)) return 'changed';
        return anyPerson.test(reply) && !ownPredicate.test(reply) && !headingStart.test(reply) && 'person';
    };
    const withdrawn = retracts(after), revised = retracts(suffix.replace(/^\s*[,;:]\s*/u, '')), cleaned = clean(prefix + hit + suffix, true);
    const family = anyPerson.test(cleaned) && (possessive.test(cleaned) || anyPerson.test(cleaned.replace(informant, '')));
    if (!contexts.has(cleaned)) contexts.set(cleaned, headingQualifiers(cleaned, 'therapy'));
    const cues = contexts.get(cleaned)!;
    const negation = cleaned.length <= 4000 && visitNegation(cleaned, at, at + hit.length, name);
    const changed = [withdrawn === 'changed', revised === 'changed', /\b(?:al posto di|invece di|fino a\w*|(?:era|stat[oa]|già) in terapia)\b/iu.test(cleaned), change.test(cleaned.slice(before))].some(Boolean);
    const replaced = [[withdrawn, after], [revised, suffix]].some(([state, reply]) => state === 'changed' && restated.test(String(reply)));
    return { replaced, family, negation, denied: [revised, spokenDenial.test(cleaned), cues.negated].some(Boolean), withdrawn, changed, suspended: cues.suspended };
}
const informant = new RegExp(String.raw`(?:secondo (?:il |la |lo )?${person}|${person} (?:riferisce|segnala|racconta|dice|conferma|ricorda)\b|(?:lo accompagna la |col )${person},? ${patient})`, 'iu');
function excerpt(text: string, hit: string, family: boolean) {
    if (text.length <= 240) return text;
    const at = text.indexOf(hit.replaceAll('\t', ' / ')), cue = (family ? anyPerson.exec(text) : negationCues(text).next().value ?? spokenDenial.exec(text))?.index ?? at;
    const left = Math.min(at, cue), right = Math.max(at + hit.length, cue + 20);
    const from = text.lastIndexOf(' ', Math.max(0, left - 65)) + 1, to = text.indexOf(' ', right + 65);
    const passage = right - left > 220 ? text.slice(from, left + 50).replace(/ \S*$/u, '') + ' … ' + text.slice(text.indexOf(' ', Math.max(left, Math.max(cue, at) - 50)) + 1, to < 0 ? undefined : to)
        : text.slice(from, to < 0 ? undefined : to);
    return (from ? '… ' : '') + passage + (to < 0 ? '' : ' …');
}

export function prepareTranscript(transcripts: string[], list = '', known = saying(transcripts)) {
    const searched = dictated(list), text = printed(transcripts.join('\n\n')).replace(/\n+/gu, '\n').trimEnd(), rows = printed(list).split('\n'), original = text + '\n\n' + rows.join('\n'), source = [spokenLines(dictated(transcripts.join('\n\n'))), searched].filter(Boolean).join('\n\n'), listed = source.length - searched.length;
    const cache = new Map<string, { passages: string[][]; missing: string; rest: string }>(), ends = [0, ...[...source.matchAll(sentenceEnd)].map(({ index }) => index + 1), source.length], nth = new Uint32Array(source.length + 1), contexts = new Map<string, ReturnType<typeof headingQualifiers>>();
    ends.forEach((from, at) => nth.fill(at, from, ends[at + 1]));
    const legible = (read: string) => read.slice(0, 4000).trim().replace(/^[^]{2400}[^]*$/u, unreadable).replace(/(?<=[.!?…])\s+/gu, ' ').replace(/[\t\n]+/gu, ' / ').slice(0, 801);
    let places: { opens: Uint32Array; closes: Uint32Array; fits: boolean } | undefined;
    const align = () => {
        const shown = [...original.matchAll(/\S+/gu)].flatMap(({ index, 0: word }) => word.normalize('NFKC').split(/\s+/u).filter(Boolean).map(() => ({ start: index, end: index + word.length })));
        const read = [...source.matchAll(/\S+/gu)], opens = new Uint32Array(source.length + 1), closes = new Uint32Array(source.length + 1), fits = read.length === shown.length;
        let from = 0, after = 0, last = 0;
        read.forEach(({ index, 0: word }, at) => shown.slice(at, at + 1).forEach(({ start, end }) => {
            opens.fill(start, from, index + word.length);
            closes.fill(last, after, index + 1);
            [from, after, last] = [index + word.length, index + 1, end];
        }));
        closes.fill(last, after);
        return { opens, closes, fits };
    }, aligned = () => places ??= align();
    const around = (index: number, end: number, [before, after]: number[], first = Math.min, last = Math.max) => {
        const { opens, closes, fits } = aligned();
        const from = Math.max(0, first(opens[index]! - 200, opens[before!]!)), to = last(closes[end]! + 400, closes[Math.min(after!, listed)]!);
        const left = from - text.slice(Math.max(0, from - 60), from).match(/\S*$/u)![0].length, right = to + text.slice(to, to + 60).match(/^\S*/u)![0].length;
        return [unreadable, `…${added}`.repeat(Number(left > 0)) + legible(text.slice(left, right)) + `${added}…`.repeat(Number(right < text.length))][Number(fits)]!;
    };
    const sentences = (start: number, end: number) => [ends[Math.max(0, nth[start]! - 1)]!, ends[Math.min(nth[end - 1]! + 3, ends.length - 1)]!];
    const heading = (from: number, to: number, { opens, closes, fits } = aligned()) => [unreadable, legible(original.slice(opens[from], closes[to]))][Number(fits)]!;
    const mentions = (name: string, groups = [[0, 0, 0, -1]]) => {
        for (const { index, 0: { length } } of unaccented(source.slice(0, listed)).matchAll(naming(name))) {
            const end = index + length, [before = 0, after = 0] = sentences(index, end), group = groups.at(-1)!;
            if ([before < group[3]!, after - group[2]! <= 600].every(Boolean)) group.splice(1, 3, end, group[2]!, after); else if (groups.push([index, end, before, after]) > readable + 1) return [unreadable];
        }
        return groups.slice(1).map(([start, end, ...limits]) => around(start!, end!, limits, Math.max, Math.min));
    };
    const boundary = (at: number) => /^(?:[!?\n]|\.(?![\p{L}\p{N}]))/u.test(source.slice(at, at + 2)), rowOf = (at: number) => source.slice(listed, at).split('\n').length - 1, beside = (at: number) => ({ index, 0: { length } }: RegExpExecArray) => [index + length > listed, at >= rowOf(index) - 1, at <= rowOf(index + length) + 1].every(Boolean);
    return Object.assign((quote: string, voice: string) => {
        if (!source) return;
        const key = JSON.stringify([quote, voice]);
        if (!cache.has(key)) {
            const passages = new Map<string, string[]>(), remove = minorDenials(voice), hits = literalQuote(source, quote), rest = legible(rows.filter((row, at) => [hits.some(beside(at)), !known(row)].some(Boolean)).join('\n'));
            let reach = 0, ahead = 0, title = '', named = [0, 0], missing = legible(text);
            for (const { index, 0: hit } of hits) {
                let start = index;
                const end = index + hit.length; if (end <= reach) continue;
                while (start && !boundary(start - 1)) start--;
                const labels = source.slice(reach, start).matchAll(/(?:^|[.!?\n]) *([\p{L} ',()-]+:(?![^\n]+\n)|(?:ANAMNESI [\p{Lu} ]+|Anamnesi familiare)(?=\n|$))/gu);
                for (const { index: at, 0: { length }, 1: label = '' } of labels) [title, named] = [label, [reach + at + length - label.length, reach + at + length]];
                if (headingStart.test(source.slice(start, end))) title = '';
                reach = end;
                while (reach < source.length && !boundary(reach - 1)) reach++; while (Number(hits[ahead]?.index) < reach) ahead++;
                const phrase = source.slice(start, reach), span = phrase.length > 2000 ? remove(phrase) : phrase;
                const shown = span.length > 4000 && !span.replaceAll(hit, '').match(/[\p{L}\p{N}]/u) ? hit : span;
                const [read, unfound] = end > listed ? [rest, missing]
                    : [around(index, hits[ahead - 1]!.index + hits[ahead - 1]![0].length, sentences(start, end)), ''];
                missing = unfound;
                const part = [title, shown, [following(source, reach), ''][Number([list, shown.endsWith('\n')].every(Boolean))]!, read, title && heading(named[0]!, named[1]!)];
                passages.set(part.join('\r'), part);
            }
            cache.set(key, { passages: [...passages.values()], missing, rest });
        }
        return { ...cache.get(key)!, contexts };
    }, { says: known, mentions });
}

export function reviewVisitFact(kind: Parameters<typeof reviewAgentFact>[0], input: Record<string, string>, pdfText: string, literal: string, fileName = '', transcripts: string[] | ReturnType<typeof prepareTranscript> = []) {
    const base = reviewAgentFact(kind, input, pdfText, literal, fileName);
    if (!base) return null;
    const note = isDictation(fileName), quote = dictated(literal), voice = [quote, ...Object.values(input)].join(' ').toLowerCase();
    const reader = Array.isArray(transcripts) ? prepareTranscript(transcripts) : transcripts, spoken = reader(quote, voice);
    const [paper = '', quotes = ''] = pdfText.replace(/^(?:Codice fiscale paziente: [^\n]*\n)?Data visita: [^\n]*\n+/iu, '').split(/Passi del dettato per i fatti strutturati:\s*/u);
    const noted = prepareTranscript([paper], quotes, [undefined, reader.says][Number(Boolean(spoken))]), written = note ? noted(quote, voice) : undefined;
    const hard = base.reviewBlockers.filter(rule => !note || base.suspension || !['Controlla a chi si riferisce il passaggio.', 'Il testo nega questa informazione: correggi il fatto o rifiutalo.',
        'Rileggi il passaggio e aggiungi il dato a mano se pertinente.', base.subjectConflict && rule.startsWith('Valori o persona diversi dal passaggio citato:') && rule].includes(rule));
    const confirmable = note && ['diagnosis', 'allergy'].includes(kind);
    const contextual = base.reviewBlockers.length > hard.length, doubts = new Map<string, string>(), { values } = base;
    let { attestation, excluded, denied } = base, statusMessage = '', context = literal, heard = new Map<string, string>();
    const name = [input.description, input.substance, input.drugName, input.code].find(Boolean) ?? '';
    if (note && spoken?.passages.length === 0) {
        if (['allergy', 'exemption'].includes(kind)) doubts.set('', UNHEARD); else hard.push(UNHEARD);
    }
    if ([note, kind === 'therapy', input.dosage, input.dosage !== 'non indicata nel documento', !reportsDose(literal, String(input.dosage))].every(Boolean)) hard.push('Controlla la dose nella fonte.');
    const [main, origin] = spoken ? [spoken, 'Nel dettato'] : [written, 'Nella nota'], cited = printed(literal).trim();
    heard.set(main?.missing ?? '', origin);
    heard.set(['', unreadable][Number(written?.passages.length === 0)]!, 'Nella nota');
    for (const reading of fileName === 'nota-visita.pdf' ? [spoken, written] : [written, spoken]) for (const part of reading?.passages ?? []) {
        const [title = '', phrase = '', next = '', legible = '', heading = ''] = part;
        const prefix = [anyPerson.test(title), spokenDenial.test(title), hasNegation(title), hasSuspension(title)].some(Boolean) ? title + ' / ' : '';
        const sentence = prefix + phrase.trim().replaceAll('\t', ' '), [match] = literalQuote(sentence, quote);
        if (!match) continue;
        const { index, 0: hit } = match, end = index + hit.length, said = base.values.status === 'suspended' ? dictatedTherapy(kind, fileName, input, sentence, index, end) : sentence;
        const { replaced, family, negation, denied: denial, withdrawn, changed, suspended } = spokenContext(said.slice(0, index), said.slice(index, end), said.slice(end), next.trimStart(), voice, name, reading!.contexts);
        if (note && input.subject !== 'familiare') excluded &&= family || negation === 'denied';
        const whole = [legible, heading + ' / ' + legible][Number([prefix, !legible.includes(heading)].every(Boolean))]!, inNote = reading === written && fileName === 'nota-visita.pdf';
        heard.set(whole, inNote ? 'Nella nota' : 'Nel dettato');
        const shown = () => confirmable && whole.length <= 800 ? whole : excerpt(prefix + (phrase + (withdrawn || closingRemark.test(next) ? next : '')).trim().replace(/[\t\n]+/gu, ' / '), hit, family);
        if (note && [replaced, (kind === 'therapy' ? adjusted : rectified).test(sentence.slice(index) + ' ' + next)].some(Boolean)) hard.push('Nel dettato il valore viene corretto: quello proposto non è più valido.');
        if (kind === 'exemption') {
            const current = (text: string) => text.replace(/non ancora scadut[oa]/giu, ''), tail = sentence.slice(end) + ' ' + next, own = current(phrase.split(/[,;\t\n]/u).find(part => part.includes(hit)) ?? sentence);
            if ([lapsed.test(own), closingRemark.test(tail), overdue.test(current(sentence)), lapsing.test(own), /^[\s,;:.]*scade(?!\p{L})/iu.test(tail)].some(Boolean)) {
                doubts.set('scadenza', `Verifica la scadenza: «${shown()}»`); continue;
            }
        }
        if (attestation && [doubtfulDiagnosis(sentence, index, end), /\b(?:se|qualora|da accertare)\b/iu.test(sentence)].some(Boolean)) attestation = { ...attestation, status: 'to_verify' };
        if (kind === 'therapy') {
            const evidence = therapyEvidence(sentence, suspended, true);
            if (changed || values.status && (evidence.conditional || evidence.status && evidence.status !== values.status)) statusMessage = `Nel dettato: «${shown()}» ${STATUS_UNCLEAR}`;
            if (changed && ![family, negation, withdrawn && anyPerson.test(next)].some(Boolean)) continue;
        }
        if (reading === written && context === literal) context = shown();
        if ([denial, withdrawn, family].some(Boolean)) {
            const passage = shown(), plain = passage + '\r' + sentence;
            const negative = [denial, withdrawn].some(Boolean) && [hasNegation, hasSuspension, (text: string) => spokenDenial.test(text), (text: string) => !anyPerson.test(text)].some(cue => cue(plain));
            denied ||= negative;
            const [intro] = heardDoubts[negative ? 'negation' : 'subject'], [, rule] = heardDoubts[family || !negative ? 'subject' : 'negation'];
            doubts.set(passage.replace(/ \/ |\s+/gu, ' ').replace(/[.!?]$/u, ''), `${inNote ? 'Nella nota' : intro}: «${passage}» ${rule}`);
        }
    }
    if (contextual && ![...doubts.values()].some(message => message.startsWith('Nella nota') || fileName !== 'nota-visita.pdf')) doubts.set(literal, `${fileName === 'nota-visita.pdf' ? 'Nella nota' : 'Nel dettato'}: «${context}» ${heardDoubts[denied ? 'negation' : 'subject'][1]}`);
    [name].filter(() => [confirmable, doubts.size, name].every(Boolean)).forEach(name => {
        for (const [origin, reads] of [['Nella nota', [written!.rest, ...noted.mentions(name)]], ['Nel dettato', reader.mentions(name)]] as const) reads.forEach(read => heard.set(read, origin));
    });
    if (heard.size > readable) heard = new Map([[unreadable, '']]);
    const unread = (read = ['', ...[...doubts.values()].flatMap(message => [...message.matchAll(/«([^]*)»/gu)].map(([, text = '']) => text))]) => [...heard].filter(([whole]) => whole.length > 800 || ![...read, cited, cited.replace(/(?<=[\p{L}\p{N}])$/u, '.')].includes(whole) && !read.some(text => contains(text, whole.replace(cuts, ''))));
    if ([confirmable, doubts.size].every(Boolean)) for (const [whole, intro] of unread()) if (whole.length <= 800) doubts.set(whole, `${intro}: «${whole}»`);
    const messages = [...new Set([...doubts.values(), ...hard])].map(message => message.replaceAll(added, ' '));
    return { ...base, attestation, excluded, messages, statusMessage, askPhysician: statusMessage ? ['status'] : base.askPhysician,
        reviewBlockers: [...new Set([...base.reviewBlockers, ...messages])],
        attribution: confirmable && doubts.size && !hard.length && !unread().length && (denied ? 'È confermata' : 'È del paziente') };
}
