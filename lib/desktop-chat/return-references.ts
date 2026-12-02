import { z } from 'zod';
import { parseStrictJson } from '../bounded-request-body';
import { alias, MAX_FACTS, MAX_REFINEMENTS, MAX_REPORTERS, proposalType, reporterRole, type ClinicalProjection } from './release-contract';

const routing = z.discriminatedUnion('disposition', [
    z.strictObject({ disposition: z.literal('patient_fact'), section: z.enum(['history', 'findings', 'assessment', 'plan']) }),
    z.strictObject({ disposition: z.enum(['tangent', 'third_party', 'interruption', 'phone_call']) }),
]);
export type DraftRouting = z.infer<typeof routing>;

export const returnProposal = z.strictObject({
    version: z.literal(1), type: proposalType, action: z.enum(['refine', 'finish']),
    draftRevision: z.int().min(0).max(MAX_REFINEMENTS),
    patient: alias, source: alias, revision: alias,
    items: z.array(z.strictObject({ fact: alias, routing,
        reporters: z.array(z.strictObject({ role: reporterRole, alias })).max(MAX_REPORTERS),
    })).max(MAX_FACTS),
});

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
        const parsed = returnProposal.safeParse(parseStrictJson(wire));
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
        return { action: p.action, routing: p.items.map(item => item.routing) };
    } catch {
        return null;
    }
}
