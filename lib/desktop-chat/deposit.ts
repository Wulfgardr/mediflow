import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { sealAgentItemNode } from '../../packages/agent-client/src/cassette-crypto';
import { createAgentCassetteStore } from '../agent-cassette-store';
import type { AgentCassetteItem } from '../agent-cassette-contract';
import type { AgentPrincipal } from '../agent-pairing-store';
import { isValidItalianTaxCode } from '../patient-identity';
import type { DesktopRecipient } from '../../packages/aip/src/desktop-chat-channel';
import { describeFact } from './fact-label';
import { desktopChatDeposit } from '../agent-cassette-queue';
import { composeDesktopProposals, type CatalogLabel, type DesktopDraft } from './proposal-intake';
import type { readDesktopSection } from './read-sections';

export type { DesktopDraft } from './proposal-intake';
export function depositDesktopDraft(db: Database.Database, principal: AgentPrincipal, host: DesktopRecipient, draft: DesktopDraft,
    source: ReturnType<typeof readDesktopSection>, referenceDay: number, label: CatalogLabel) {
    if (!db.inTransaction || draft.type !== 'visit_note' || draft.action !== 'finish'
        || draft.sourceRevision !== source.revision || draft.sourceId !== source.sourceId) throw new Error('deposit_unavailable');
    const proposals = composeDesktopProposals(draft, source, referenceDay, label);
    if (!draft.patientFacts.length && !proposals.length) throw new Error('deposit_unavailable');
    const patient = db.prepare("SELECT tax_code FROM patients WHERE id=? AND identifier_type='cf' AND NOT is_archived AND deleted_at IS NULL")
        .get(draft.selection.patientId) as { tax_code: string } | undefined;
    if (!patient || !isValidItalianTaxCode(patient.tax_code)) throw new Error('deposit_unavailable');
    const facts = new Map(source.segments.flatMap(s => s.kind === 'patient_fact' ? [[s.factId, s] as const] : []));
    const sections = { history: 'Anamnesi', findings: 'Reperti', assessment: 'Valutazione', plan: 'Piano' };
    const lines = draft.patientFacts.map(({ factId, section }) => {
        const s = facts.get(factId);
        if (!s || s.subjectId !== draft.selection.patientId) throw new Error('deposit_unavailable');
        return sections[section] + ' · ' + describeFact(s.value) + ' · ' + new Date((referenceDay + s.dayOffset) * 86_400_000).toISOString().slice(0, 10);
    });
    const visitId = randomUUID();
    const seal = (kind: 'anchor' | AgentCassetteItem['kind'], id: string, value: unknown) => {
        const bytes = Buffer.from(JSON.stringify(value));
        try { return { byteLength: bytes.length, envelope: sealAgentItemNode(principal.publicKey,
            { mandateRef: principal.mandateRef, visitId, itemId: id, kind }, bytes) }; }
        finally { bytes.fill(0); }
    };
    const store = createAgentCassetteStore(db);
    const anchor = seal('anchor', visitId, { fiscalCode: patient.tax_code, desktopPatientId: draft.selection.patientId });
    let revision = store.open(principal, visitId, anchor.envelope).revision;
    const add = (kind: AgentCassetteItem['kind'], value: unknown) => {
        const id = randomUUID();
        revision = store.add(principal, visitId, revision, { id, kind, documentHash: null, ...seal(kind, id, value) }).revision;
    };
    if (lines.length) add('note', { text: lines.join('\n'), source: 'desktop_chat',
        sourceId: draft.sourceId, sourceRevision: draft.sourceRevision, facts: draft.patientFacts });
    for (const { kind, ...value } of proposals) add(kind, value);
    store.close(principal, visitId, revision);
    const time = Date.now();
    const suggested = proposals.filter(item => item.origin.basis === 'model').length;
    db.prepare(`INSERT INTO audit_events(event_id,schema_version,event_type,occurred_at,outcome,actor_type,actor_ref,
        subject_type,subject_ref,source_surface,proposer_ref,mandate_ref,model_provider,redacted_metadata,created_at)
        VALUES (?,1,'agent.operation.attempted',?,'success','user',?,'agent_operation',?,'agent',?,?,?,?,?)`)
        .run(randomUUID(), time, principal.actorRef, visitId, principal.agentRef, principal.mandateRef, principal.modelProvider,
            JSON.stringify({ counts: proposals.length + (lines.length ? 1 : 0),
                flags: [desktopChatDeposit, 'host:' + host.host, 'operation:' + source.operation, 'model_suggestions:' + suggested] }),
            Math.floor(time / 1000));
    return { visitId, items: proposals.length + (lines.length ? 1 : 0) };
}
