import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { readAgentCassette } from '../agent-cassette-store';
import type { AgentPrincipal } from '../agent-pairing-store';
import { openDesktopChatTab } from '../desktop-chat/release-owner';
import { depositDesktopDraft } from '../desktop-chat/deposit';
import { readDesktopSection, type WebSource } from '../desktop-chat/read-sections';
import { type CatalogContains, type DesktopRecipient, type DesktopSelection, type ReleaseRequest, type VisitSegment } from '../desktop-chat/release-contract';
import type { DesktopCommand } from '../../packages/aip/src/desktop-chat-channel';
import type { WebSessionProjection } from './web-auth-lifecycle-owner-adapter';

const denied = (): never => { throw new Error('desktop_chat_unavailable'); };
const opaque = () => randomBytes(16).toString('hex');
type Binding = ReturnType<ReturnType<typeof openDesktopChatTab>['bind']>;
type View = { referenceDay: number; binding: Binding; current(): boolean; close(): void; webId: string; tabKey: string; read: () => ReturnType<typeof readDesktopSection> };
type Entry = {
    host: DesktopRecipient; principal: AgentPrincipal; channel: string; operation: ReleaseRequest['operation'];
    expires: number; closeChannel(): void; view?: View; claiming: boolean; permitted(): boolean;
    segments?: VisitSegment[]; delivery?: string;
    finished?: { visitId: string; digest: string; draftRevision: number };
};
const runtime = globalThis as typeof globalThis & { mediflowDesktopRequests?: Map<string, Entry> };
const entries = runtime.mediflowDesktopRequests ??= new Map<string, Entry>();
function forget(id: string) {
    const entry = entries.get(id);
    entries.delete(id);
    entry?.view?.close();
    entry?.closeChannel();
}
function live(id: string) {
    const entry = entries.get(id);
    if (!entry || performance.now() >= entry.expires || !entry.permitted()) { forget(id); return denied(); }
    return entry;
}
function desktopAgentOperation(host: DesktopRecipient) {
    return host.host === 'claude_desktop' ? 'chat.claude' as const : 'chat.codex' as const;
}

export function desktopAgentCall(database: Database.Database, principal: AgentPrincipal, host: DesktopRecipient,
    channel: string, command: DesktopCommand, permitted: () => boolean, disconnected: AbortSignal) {
    if (!database.inTransaction || !principal.allowsClinicalEgress || principal.modelProvider !== host.provider
        || !principal.operations.includes(desktopAgentOperation(host))) return denied();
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
        if (!bytes) return denied();
        return { projection: bytes.toString('utf8') };
    }
    const wire = JSON.stringify(command.args.proposal);
    const digest = createHash('sha256').update(wire).digest('hex');
    if (e.finished) {
        if (!e.view.current() || e.finished.digest !== digest) return denied();
        const cassette = readAgentCassette(database, e.finished.visitId, principal.actorRef);
        if (cassette?.status !== 'closed' || cassette.mandateRef !== principal.mandateRef || cassette.agentRef !== principal.agentRef) return denied();
        return { status: 'deposited', draftRevision: e.finished.draftRevision };
    }
    const draft = e.view.binding.web.resolveReturn(wire);
    if (!draft) return denied();
    if (draft.action === 'refine') return { status: 'refined', draftRevision: draft.draftRevision };
    try {
        const visitId = depositDesktopDraft(database, principal, draft, e.view.read(), e.view.referenceDay);
        e.finished = { visitId, digest, draftRevision: draft.draftRevision };
        return { status: 'deposited', draftRevision: draft.draftRevision };
    } catch { forget(command.args.request); return denied(); }
}

export function inspectDesktopRequest(id: string, session: WebSessionProjection, generation: string) {
    const e = live(id);
    if (e.claiming || e.view || e.principal.actorRef !== session.userId || e.principal.archiveGeneration !== generation) return denied();
    return { operation: e.operation, segments: e.segments ?? [] };
}

export async function previewDesktopRequest(id: string, session: WebSessionProjection, generation: string,
    tabKey: string, lifetime: AbortSignal, input: WebSource, database: Database.Database,
    currentSelection: () => DesktopSelection | null, catalog: CatalogContains) {
    const e = live(id);
    if (e.claiming || e.view || lifetime.aborted || e.principal.actorRef !== session.userId
        || e.principal.archiveGeneration !== generation) return denied();
    e.claiming = true;
    try {
        const selection = currentSelection();
        if (!selection || selection.patientId !== input.patientId || selection.archiveGeneration !== generation) { forget(id); return denied(); }
        const today = Math.floor(Date.now() / 86_400_000);
        const read = () => readDesktopSection(database, selection, input, e.operation, catalog, today,
            e.segments ? { sourceId: id, segments: e.segments } : undefined);
        const sourceId = e.operation === 'document' ? input.documentId : e.operation === 'reviewed_visit' ? id : e.operation;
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
            e.view = { referenceDay: today, binding, webId: session.id, tabKey, read, current: tab.isCurrent,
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
