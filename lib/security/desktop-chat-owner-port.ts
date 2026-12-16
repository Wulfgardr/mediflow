import 'server-only';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { readAgentCassette } from '../agent-cassette-store';
import type { AgentPrincipal } from '../agent-pairing-store';
import { openDesktopChatTab } from '../desktop-chat/release-owner';
import { depositDesktopDraft } from '../desktop-chat/deposit';
import type { CatalogLabel } from '../desktop-chat/proposal-intake';
import { readDesktopSection, type WebSource } from '../desktop-chat/read-sections';
import { readVoiceSource } from '../desktop-chat/voice-release';
import { type CatalogContains, type DesktopRecipient, type DesktopSelection, type ReleaseRequest, type VisitSegment } from '../desktop-chat/release-contract';
import { DESKTOP_CHANNELS, type DesktopCommand } from '../../packages/aip/src/desktop-chat-channel';
import type { WebSessionProjection } from './web-auth-lifecycle-owner-adapter';
import { desktopDenied } from './desktop-chat-agent-http';

const denied = (): never => { throw new Error('desktop_chat_unavailable'); };
const opaque = () => randomBytes(16).toString('hex');
type Binding = ReturnType<ReturnType<typeof openDesktopChatTab>['bind']>;
type WebEvent = 'read' | 'deposited' | 'closed';
type View = { referenceDay: number; binding: Binding; current(): boolean; close(): void; webId: string; tabKey: string; read: () => ReturnType<typeof readDesktopSection>;
    notify: ((event: WebEvent) => void) | undefined;
    recording: string | null; label: CatalogLabel };
type Entry = {
    host: DesktopRecipient; principal: AgentPrincipal; channel: string; operation: ReleaseRequest['operation'];
    expires: number; closeChannel(): void; view?: View; claiming: boolean; permitted(): boolean;
    segments?: VisitSegment[]; inspectedVoice?: string; delivery?: string;
    finished?: { visitId: string; digest: string; draftRevision: number; items: number };
};
const runtime = globalThis as typeof globalThis & { mediflowDesktopRequests?: Map<string, Entry> };
const entries = runtime.mediflowDesktopRequests ??= new Map<string, Entry>();
function forget(id: string) {
    const entry = entries.get(id);
    entries.delete(id);
    entry?.view?.close();
    entry?.closeChannel();
    entry?.view?.notify?.('closed');
}
export function desktopNotice(command: DesktopCommand, result: ReturnType<typeof desktopAgentCall>) {
    if (command.tool === 'start' || result instanceof Response) return;
    const notify = entries.get(command.args.request)?.view?.notify;
    if ('projection' in result) return () => notify?.('read');
    return result.status === 'deposited' ? () => notify?.('deposited') : undefined;
}
function live(id: string) {
    const entry = entries.get(id);
    if (!entry || performance.now() >= entry.expires || !entry.permitted()) { forget(id); return denied(); }
    return entry;
}
function releaseReceipt(database: Database.Database, principal: AgentPrincipal, entry: Entry, recording: string, delivered: boolean) {
    const time = Date.now();
    database.prepare(`INSERT INTO audit_events(event_id,schema_version,event_type,occurred_at,outcome,actor_type,actor_ref,
        subject_type,subject_ref,source_surface,proposer_ref,mandate_ref,model_provider,redacted_metadata,created_at)
        VALUES (?,1,'agent.operation.attempted',?,?,'user',?,'agent_operation',?,'agent',?,?,?,?,?)`)
        .run(randomUUID(), time, delivered ? 'success' : 'denied', principal.actorRef, recording, principal.agentRef, principal.mandateRef,
            entry.host.provider, JSON.stringify({ flags: ['desktop_chat_release', 'host:' + entry.host.host, 'operation:' + entry.operation] }),
            Math.floor(time / 1000));
}

export function desktopAgentCall(database: Database.Database, principal: AgentPrincipal, host: DesktopRecipient,
    channel: string, command: DesktopCommand, permitted: () => boolean, disconnected: AbortSignal) {
    if (!database.inTransaction || !principal.allowsClinicalEgress || principal.modelProvider !== host.provider
        || !principal.operations.includes(DESKTOP_CHANNELS[host.host].scope)) return denied();
    if (command.tool === 'start') {
        for (const [id, entry] of entries) if (performance.now() >= entry.expires) forget(id);
        if (entries.size >= 64) return denied();
        const id = opaque();
        if (disconnected.aborted) return denied();
        const opened = new AbortController();
        const expire = () => forget(id);
        const timer = setTimeout(() => { if (!entries.get(id)?.view) expire(); }, 60_000);
        timer.unref();
        disconnected.addEventListener('abort', expire, { once: true });
        entries.set(id, { host, principal, channel, operation: command.args.operation, segments: command.args.segments, permitted, claiming: false,
            closeChannel() { clearTimeout(timer); disconnected.removeEventListener('abort', expire); opened.abort(); },
            expires: performance.now() + 60_000 });
        const receipt = { status: 'awaiting_web_consent', request: id };
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode(JSON.stringify(receipt) + '\n'));
                opened.signal.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
            },
            cancel: expire,
        });
        return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' } });
    }
    const e = live(command.args.request);
    if (e.principal.agentRef !== principal.agentRef || e.principal.mandateRef !== principal.mandateRef
        || e.host.host !== host.host || e.channel !== channel || !e.view) return denied();
    if (command.tool === 'read') {
        if (e.delivery !== command.args.delivery) return denied();
        delete e.delivery;
        const bytes = e.view.binding.port.consume();
        if (e.view.recording) releaseReceipt(database, principal, e, e.view.recording, bytes !== null);
        if (!bytes) return e.view.recording ? desktopDenied() : denied();
        return { projection: bytes.toString('utf8') };
    }
    const wire = JSON.stringify(command.args.proposal);
    const digest = createHash('sha256').update(command.tool).update(wire).digest('hex');
    const deposited = ({ draftRevision, items }: { draftRevision: number; items: number }) => command.tool === 'propose'
        ? { status: 'deposited', draftRevision, items } : { status: 'deposited', draftRevision };
    if (e.finished) {
        if (!e.view.current() || e.finished.digest !== digest) return denied();
        const cassette = readAgentCassette(database, e.finished.visitId, principal.actorRef);
        if (cassette?.status !== 'closed' || cassette.mandateRef !== principal.mandateRef || cassette.agentRef !== principal.agentRef) return denied();
        return deposited(e.finished);
    }
    const draft = e.view.binding.web.resolveReturn(wire);
    if (!draft) return denied();
    if (draft.action === 'refine') return { status: 'refined', draftRevision: draft.draftRevision };
    try {
        const receipt = depositDesktopDraft(database, principal, host, draft, e.view.read(), e.view.referenceDay, e.view.label);
        e.finished = { ...receipt, digest, draftRevision: draft.draftRevision };
        return deposited(e.finished);
    } catch { forget(command.args.request); return denied(); }
}

export function inspectDesktopRequest(id: string, session: WebSessionProjection, generation: string, patientId: string) {
    const e = live(id);
    if (e.claiming || e.view || e.principal.actorRef !== session.userId || e.principal.archiveGeneration !== generation) return denied();
    const info = { operation: e.operation, recipient: e.host };
    if (e.operation !== 'recorded_visit') return { ...info, segments: e.segments ?? [] };
    const recording = readVoiceSource(session.id);
    if (recording?.patientId !== patientId || !recording.candidates.length || e.inspectedVoice && recording.ref !== e.inspectedVoice) {
        forget(id); return denied();
    }
    e.inspectedVoice = recording.ref;
    return { ...info, segments: recording.candidates };
}

export async function previewDesktopRequest(id: string, session: WebSessionProjection, generation: string,
    tabKey: string, lifetime: AbortSignal, input: WebSource, database: Database.Database,
    currentSelection: () => DesktopSelection | null, catalog: CatalogContains, label: CatalogLabel, notify?: View['notify']) {
    const e = live(id);
    if (e.claiming || e.view || lifetime.aborted || e.principal.actorRef !== session.userId
        || e.principal.archiveGeneration !== generation) return denied();
    e.claiming = true;
    try {
        const selection = currentSelection();
        if (!selection || selection.patientId !== input.patientId || selection.archiveGeneration !== generation) { forget(id); return denied(); }
        const today = Math.floor(Date.now() / 86_400_000);
        const recorded = e.operation === 'recorded_visit' ? readVoiceSource(session.id) : null;
        if (e.operation === 'recorded_visit' && (recorded?.patientId !== selection.patientId || recorded.ref !== e.inspectedVoice)) {
            forget(id); return denied();
        }
        const visit = () => {
            if (!recorded) return e.segments ? { sourceId: id, segments: e.segments } : undefined;
            const current = readVoiceSource(session.id);
            if (current?.patientId !== selection.patientId || current.ref !== recorded.ref) throw new Error('recording_withdrawn');
            return { sourceId: id, segments: current.candidates, recording: { ref: current.ref, unrepresented: current.unrepresented } };
        };
        const read = () => readDesktopSection(database, selection, input, e.operation, catalog, today, visit());
        const sourceId = e.operation === 'document' ? input.documentId : e.operation === 'reviewed_visit' || recorded ? id : e.operation;
        if (!sourceId) { forget(id); return denied(); }
        const tab = openDesktopChatTab(session, tabKey + '-' + e.host.host, lifetime, {
            readSelection: currentSelection, permits: () => entries.get(id) === e && e.permitted(),
            readRevision: () => read().revision, readSource: async () => read(), catalogContains: catalog,
        });
        try {
            const binding = tab.bind({ operation: e.operation, recipient: e.host, requestId: id, sourceId, returnType: 'visit_note' }, lifetime);
            const expire = () => forget(id);
            const timer = setTimeout(expire, 300_000);
            timer.unref();
            e.view = { referenceDay: today, binding, webId: session.id, tabKey, read, current: tab.isCurrent, recording: recorded?.ref ?? null, label, notify,
                close() { lifetime.removeEventListener('abort', expire); clearTimeout(timer); tab.close(); } };
            e.expires = performance.now() + 300_000;
            lifetime.addEventListener('abort', expire, { once: true });
            return await binding.web.prepare();
        } catch { tab.close(); throw new Error(); }
    } catch { forget(id); return denied(); }
}

export function confirmDesktopRequest(id: string, session: WebSessionProjection, tabKey: string, digest: string) {
    const entry = live(id);
    const view = entry.view;
    if (view?.webId !== session.id || view.tabKey !== tabKey || !view.binding.web.confirm(digest)) return denied();
    entry.delivery = opaque();
    return entry.delivery;
}
