import { z } from 'zod';
import type { Patient } from '@/lib/db';
import type { OpenedAgentVisit } from '@/lib/agent-cassette-client';
import { isAgentId } from '@/lib/agent-cassette-crypto';

type Voce = { item_id: string; kind: OpenedAgentVisit['items'][number]['kind']; decision: 'applied' | 'discarded' | 'pending';
    corrected: boolean; commitment_ref: string | null; decided_at: string | null };
export type EsitoVisita = { visit_id: string; state: 'pending' | 'partial' | 'decided' | 'applied' | 'discarded'; items: Voce[] };
type Attesa = { impegno_rif: string };

export function correlazioneAtteseDaVisita(outcome: EsitoVisita, attese: readonly Attesa[]) {
    return attese.flatMap(({ impegno_rif }) => {
        if (!impegno_rif || attese.filter(a => a.impegno_rif === impegno_rif).length !== 1) return [];
        const items = outcome.items.filter(i => i.decision === 'applied' && i.commitment_ref === impegno_rif);
        return items.length ? [{ impegno_rif, visit_id: outcome.visit_id, item_ids: items.map(i => i.item_id) }] : [];
    });
}

const id = z.string().refine(isAgentId);
const cassette = z.object({
    id, actorRef: z.string(), archiveGeneration: z.string(), mandateRef: id, agentRef: id,
    status: z.enum(['open', 'closed']), publicKey: z.string(), wrappedPrivateKey: z.string(),
    modelProvider: z.enum(['openai', 'anthropic', 'local']), allowsClinicalEgress: z.number(),
    anchorCiphertext: z.string(), itemsCiphertext: z.string(), revision: z.int(), depositedAt: z.int(), modifiedAt: z.int(),
    appliedItemIds: z.array(id), discardedItemIds: z.array(id), correctedItemIds: z.array(id),
});
const evento = z.object({ subjectRef: z.string().nullable(), requestId: z.string().nullable(), occurredAt: z.iso.datetime(),
    sourceSurface: z.string(), mandateRef: z.string().nullable(), proposerRef: z.string().nullable() });
const riferimento = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u);

export function statoVisita(items: Voce[], discarded: boolean): EsitoVisita['state'] {
    if (discarded) {
        if (items.some(i => i.decision === 'pending')) throw new Error('unavailable');
        return 'discarded';
    }
    if (items.every(i => i.decision === 'pending')) return 'pending';
    if (items.some(i => i.decision === 'pending')) return 'partial';
    return items.some(i => i.decision === 'discarded') ? 'decided' : 'applied';
}

export async function esitoVisita(p: Patient, visit_id: string, actor: string, generation: string, signal: AbortSignal): Promise<EsitoVisita> {
    async function get(url: string): Promise<unknown> {
        const response = await fetch(url, { signal, cache: 'no-store' });
        if (!response.ok) throw new Error('unavailable');
        return response.json();
    }
    const url = '/api/agent-mandates/incoming?visit=' + encodeURIComponent(visit_id);
    const row = cassette.parse(await get(url));
    if (row.archiveGeneration !== generation) throw new Error('ARCHIVE_REPLACED');
    if (row.actorRef !== actor || row.id !== visit_id) throw new Error('unavailable');
    const { openAgentVisit } = await import('@/lib/agent-cassette-client');
    const visit = await openAgentVisit(row);
    if ((p.identifierType ?? 'cf') !== 'cf' || !p.taxCode || visit.anchor.fiscalCode !== p.taxCode
        || (visit.anchor.desktopPatientId !== undefined && visit.anchor.desktopPatientId !== p.id)) throw new Error('unavailable');
    async function audit(type: string) {
        const query = new URLSearchParams({ actorRef: actor, eventType: 'agent.' + type, outcome: 'success', subjectType: 'agent_operation', limit: '200' });
        return z.array(evento).parse(await get('/api/system/audit?' + query)).filter(e =>
            e.sourceSurface === 'agent' && e.mandateRef === row.mandateRef && e.proposerRef === row.agentRef);
    }
    const applied = row.appliedItemIds.length ? await audit('item.applied') : [];
    const discarded = row.discardedItemIds.length ? await audit('item.discarded') : [];
    const items = visit.items.map(({ id, kind, value }): Voce => {
        const kept = row.appliedItemIds.includes(id);
        const rejected = row.discardedItemIds.includes(id);
        const corrected = row.correctedItemIds.includes(id);
        if ((kept && rejected) || (corrected && !kept)) throw new Error('unavailable');
        const event = (kept ? applied : discarded).find(e => e.requestId === visit_id && e.subjectRef === id);
        return { item_id: id, kind, decision: kept ? 'applied' : rejected ? 'discarded' : 'pending', corrected,
            commitment_ref: riferimento.safeParse(value.impegno_rif ?? value.commitment_ref).data ?? null,
            decided_at: (kept || rejected) && event ? event.occurredAt : null };
    });
    const closed = async (type: string) => (await audit(type)).some(e => e.subjectRef === visit_id);
    const state = statoVisita(items, await closed('visit.discarded'));
    if (state === 'decided' && !await closed('visit.decided')) throw new Error('unavailable');
    if (JSON.stringify(cassette.parse(await get(url))) !== JSON.stringify(row)) throw new Error('unavailable');
    return { visit_id, items, state };
}
