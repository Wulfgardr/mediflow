import { NextResponse } from 'next/server';
import { entryRevisionResponse } from '@/lib/entry-revision-read';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';
import { hasAttestedLoopbackIngress } from '@/lib/security/loopback-ingress.mjs';

export async function GET(request: Request, { params }: { params: Promise<{ id: string; entryId: string }> }) {
    if (!hasAttestedLoopbackIngress(request)) {
        return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    return entryRevisionResponse(request, params, session);
}
