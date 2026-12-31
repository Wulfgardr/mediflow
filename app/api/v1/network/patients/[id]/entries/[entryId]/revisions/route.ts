import { NextResponse } from 'next/server';
import { entryRevisionResponse } from '@/lib/entry-revision-read';
import { NETWORK_ENTRY_READ_CAPABILITY } from '@/lib/network-entry-read';
import { requireNetworkCapabilityContext } from '@/lib/network-write-context';
import { hasAttestedLoopbackIngress } from '@/lib/security/loopback-ingress.mjs';

export async function GET(request: Request, { params }: { params: Promise<{ id: string; entryId: string }> }) {
    if (!hasAttestedLoopbackIngress(request)) {
        return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }
    const resolved = await requireNetworkCapabilityContext(request, NETWORK_ENTRY_READ_CAPABILITY);
    if (!resolved.ok) return resolved.response;
    const { session, scopeAmbulatoryId } = resolved.context;
    if (session.authChannel !== 'native') return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return entryRevisionResponse(request, params, session, scopeAmbulatoryId);
}
