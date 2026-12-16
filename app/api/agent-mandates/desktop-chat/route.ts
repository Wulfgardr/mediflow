import { cookies } from 'next/headers';
import { z } from 'zod';
import { openDbServer } from '@/lib/db-server';
import { webSource } from '@/lib/desktop-chat/read-sections';
import { getWhoCatalogStore, whoCatalogEnabled } from '@/lib/reference-data/icd11-embedded-production';
import { currentProfileScope } from '@/lib/patient-profile-service';
import { requireAgentSettingsSession } from '@/lib/security/agent-settings-session';
import { currentArchiveGeneration } from '@/lib/security/archive-session-generation';
import { desktopBody, desktopDenied } from '@/lib/security/desktop-chat-agent-http';
import { confirmDesktopRequest, inspectDesktopRequest, previewDesktopRequest } from '@/lib/security/desktop-chat-owner-port';
import { serverSessionProjectionOwnerRegistry } from '@/lib/security/server-session-projection-owner-production';
import { alias } from '@/packages/aip/src/desktop-chat-channel';

export const runtime = 'nodejs';
const webCommand = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('inspect'), request: alias, tab: z.uuid(), patient: z.string().min(1).max(256) }),
    z.strictObject({ action: z.literal('preview'), request: alias, tab: z.uuid(), source: webSource, expectedEpoch: z.int().nonnegative() }),
    z.strictObject({ action: z.literal('confirm'), request: alias, tab: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/u) }),
]);

type Owner = ReturnType<typeof serverSessionProjectionOwnerRegistry.acquire>;
type Lease = ReturnType<Owner['issueSelection']>;
const selections = new WeakMap<Owner, { patient: string; ambulatory: string; lease: Lease }>();

export async function POST(request: Request) {
    try {
        if (!await requireAgentSettingsSession(request, true)) return desktopDenied();
        const body = webCommand.parse(await desktopBody(request));
        const cookie = (await cookies()).get('ambulatory_id')?.value ?? null;
        const access = await requireAgentSettingsSession(request, true);
        if (!access || access.generation !== currentArchiveGeneration()) return desktopDenied();
        if (body.action === 'inspect') return Response.json(inspectDesktopRequest(body.request, access.session, access.generation, body.patient),
            { headers: { 'Cache-Control': 'no-store' } });
        if (body.action === 'confirm') {
            const delivery = confirmDesktopRequest(body.request, access.session, body.tab, body.digest);
            return Response.json({ delivery }, { headers: { 'Cache-Control': 'no-store' } });
        }
        const { session, generation } = access;
        const db = openDbServer(), owner = serverSessionProjectionOwnerRegistry.acquire(session);
        const ambulatoryId = currentProfileScope(request, cookie);
        const lifetime = new AbortController();
        const signal = AbortSignal.any([request.signal, lifetime.signal, AbortSignal.timeout(300_000)]);
        let lease: ReturnType<typeof owner.issueSelection> | undefined;
        const selection = () => {
            if (signal.aborted || generation !== currentArchiveGeneration() || currentProfileScope(request, cookie) !== ambulatoryId) return null;
            if (!lease) {
                const previous = selections.get(owner);
                if (previous?.patient === body.source.patientId && previous.ambulatory === ambulatoryId
                    && previous.lease.selectionEpoch === body.expectedEpoch && owner.snapshotSelectionEpoch(session) === body.expectedEpoch) {
                    lease = previous.lease;
                } else {
                    lease = owner.issueSelection({ expectedEpoch: body.expectedEpoch, patientId: body.source.patientId, ambulatoryId });
                    selections.set(owner, { patient: body.source.patientId, ambulatory: ambulatoryId, lease });
                }
            }
            const { sessionRef, selectionEpoch, patientRef, ambulatoryRef, leaseRef } = lease;
            const pair = owner.dereferenceSelection(session, { sessionRef, selectionEpoch, patientRef, ambulatoryRef, leaseRef });
            return { archiveGeneration: generation, selectionEpoch, patientId: pair.patientId, visitId: null };
        };
        const title = (system: 'ATC' | 'ICD-11', code: string) => system === 'ATC'
            ? db.prepare("SELECT coalesce(nullif(trim(active_principle),''),name) FROM drugs WHERE atc=? ORDER BY aic LIMIT 1").pluck().get(code) as string | undefined ?? null
            : whoCatalogEnabled() ? getWhoCatalogStore().findCode(code)?.title ?? null : null;
        let output: ReadableStreamDefaultController<Uint8Array> | undefined;
        let deposited = false;
        const write = (message: unknown) => output?.enqueue(new TextEncoder().encode(JSON.stringify(message) + '\n'));
        const preview = await previewDesktopRequest(body.request, session, generation, body.tab, signal, body.source, db,
            selection, (system, code) => system === 'ATC' ? Boolean(db.prepare('SELECT 1 FROM drugs WHERE atc=? LIMIT 1').get(code))
                : whoCatalogEnabled() && Boolean(getWhoCatalogStore().findCode(code)), title, event => {
                    if (event === 'closed') lifetime.abort();
                    else if (!signal.aborted && !deposited) {
                        try { write(event); } catch (error) { lifetime.abort(error); }
                        deposited = event === 'deposited';
                    }
                });
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                signal.throwIfAborted();
                output = controller;
                write(preview);
                signal.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
            },
            cancel() { lifetime.abort(); },
        });
        return new Response(stream, { headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/x-ndjson' } });
    } catch { return desktopDenied(); }
}
