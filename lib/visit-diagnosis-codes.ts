import aliases from '../assets/reference-data/icd11/visit-aliases.json' with { type: 'json' };
import { checkWhoCode } from './icd-code-check-client';

export type CodeCandidate = { code: string; title: string };
export const normalizeVisitTitle = (value: string) => value.normalize('NFC').toLowerCase().replace(/[,\s]+/gu, ' ').trim();

async function embeddedTitle(code: string, signal: AbortSignal) {
    const result = await checkWhoCode(code, aliases.release, signal);
    return result.receipt.source === 'embedded' ? result.entry?.stemTitle : undefined;
}

export async function visitDiagnosisCodes(values: Record<string, string>, verified: boolean, signal: AbortSignal, lookup = embeddedTitle) {
    const description = normalizeVisitTitle(values.description ?? '');
    const matches = aliases.aliases.filter(row => normalizeVisitTitle(row.alias) === description && row.required.every(word => description.includes(normalizeVisitTitle(word))));
    const codes = new Set(matches.flatMap(row => [row.code, ...row.alternatives]));
    if (values.proposedCode) codes.add(values.proposedCode);
    for (const group of aliases.ambiguousTitles) {
        if (group.some(code => codes.has(code))) for (const code of group) codes.add(code);
    }
    if (!codes.size || values.code && !values.proposedCode) return null;
    const options: CodeCandidate[] = [];
    for (const code of codes) {
        if (/^X|[&/]/iu.test(code)) continue;
        const title = await lookup(code, signal).catch(() => undefined);
        signal.throwIfAborted();
        if (title) options.push({ code, title });
    }
    const [candidate] = options;
    const clear = verified && !matches.some(row => row.review) && (values.subject === undefined || values.subject === 'paziente') && !values.code && !values.system && codes.size === 1 && candidate
        && (normalizeVisitTitle(candidate.title) === description || matches.length === 1 && matches[0]!.title === candidate.title)
        ? candidate : null;
    return { options, clear };
}
