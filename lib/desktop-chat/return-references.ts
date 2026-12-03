import { parseStrictJson } from '../bounded-request-body';
import { proposalDeposit, returnProposal, MAX_REFINEMENTS, type ClinicalProjection } from '../../packages/aip/src/desktop-chat-channel';
export { returnProposal, type DraftRouting } from '../../packages/aip/src/desktop-chat-channel';

const ISOLATING = new Set(['third_party', 'interruption', 'phone_call']);

function withinReferenceDepth(wire: string) {
    let depth = 0;
    let quoted = false;
    for (let i = 0; i < wire.length; i++) {
        const c = wire[i];
        if (quoted && c === '\\') { i++; continue; }
        if (c === '"') quoted = !quoted;
        if (quoted) continue;
        if (c === '{' || c === '[') depth++;
        if (c === '}' || c === ']') depth--;
        if (depth < 0 || depth > 5) return false;
    }
    return depth === 0;
}

export function validateReturnReferences(wire: string, issued: ClinicalProjection, draftRevision: number) {
    if (typeof wire !== 'string' || wire.length > 65_536 || Buffer.byteLength(wire) > 65_536) return null;
    try {
        if (!withinReferenceDepth(wire)) return null;
        const value = parseStrictJson(wire);
        const deposit = typeof value === 'object' && value !== null && Object.hasOwn(value, 'proposals')
            ? proposalDeposit.safeParse(value) : null;
        const parsed = deposit ?? returnProposal.safeParse(value);
        if (!parsed.success) return null;
        const p = parsed.data;
        if (p.type !== issued.returnType || p.draftRevision !== draftRevision
            || (p.action === 'refine' && (p.type !== 'visit_note' || draftRevision >= MAX_REFINEMENTS))
            || p.patient !== issued.patient || p.source !== issued.source || p.revision !== issued.revision
            || p.items.length !== issued.facts.length) return null;
        for (const [index, item] of p.items.entries()) {
            const expected = issued.facts[index];
            if (item.fact !== expected.fact || item.reporters.length !== expected.reporters.length) return null;
            if (item.reporters.some((ref, slot) => ref.alias !== expected.reporters[slot].alias
                || ref.role !== expected.reporters[slot].role)) return null;
        }
        const position = new Map(issued.facts.map((fact, index) => [fact.fact, index]));
        const proposals = [];
        for (const { evidence, ...proposed } of deposit?.success ? deposit.data.proposals : []) {
            const indexes = evidence.map(reference => position.get(reference) ?? -1);
            if (new Set(indexes).size !== indexes.length
                || indexes.some(index => index < 0 || ISOLATING.has(p.items[index].routing.disposition))) return null;
            proposals.push({ ...proposed, evidence: indexes });
        }
        return { action: p.action, routing: p.items.map(item => item.routing), proposals };
    } catch {
        return null;
    }
}
