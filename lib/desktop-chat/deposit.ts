import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { sealAgentItemNode } from '../../packages/agent-client/src/cassette-crypto';
import { createAgentCassetteStore } from '../agent-cassette-store';
import type { AgentPrincipal } from '../agent-pairing-store';
import { isValidItalianTaxCode } from '../patient-identity';
import { describeFact } from './fact-label';
import type { readDesktopSection } from './read-sections';
import type { openDesktopChatTab } from './release-owner';

type Binding = ReturnType<ReturnType<typeof openDesktopChatTab>['bind']>;
export type DesktopDraft = NonNullable<ReturnType<Binding['web']['resolveReturn']>>;
export function depositDesktopDraft(db: Database.Database, principal: AgentPrincipal, draft: DesktopDraft,
    source: ReturnType<typeof readDesktopSection>, referenceDay: number) {
    if (!db.inTransaction || draft.type !== 'visit_note' || draft.action !== 'finish' || !draft.patientFacts.length
        || draft.sourceRevision !== source.revision || draft.sourceId !== source.sourceId) throw new Error('deposit_unavailable');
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
    const visitId = randomUUID(), itemId = randomUUID();
    const seal = (kind: 'anchor' | 'note', id: string, value: unknown) => {
        const bytes = Buffer.from(JSON.stringify(value));
        try { return { byteLength: bytes.length, envelope: sealAgentItemNode(principal.publicKey,
            { mandateRef: principal.mandateRef, visitId, itemId: id, kind }, bytes) }; }
        finally { bytes.fill(0); }
    };
    const store = createAgentCassetteStore(db);
    const anchor = seal('anchor', visitId, { fiscalCode: patient.tax_code, desktopPatientId: draft.selection.patientId });
    const note = seal('note', itemId, { text: lines.join('\n'), source: 'desktop_chat',
        sourceId: draft.sourceId, sourceRevision: draft.sourceRevision, facts: draft.patientFacts });
    const opened = store.open(principal, visitId, anchor.envelope);
    const added = store.add(principal, visitId, opened.revision, { id: itemId, kind: 'note', documentHash: null, ...note });
    return store.close(principal, visitId, added.revision).visitId;
}
