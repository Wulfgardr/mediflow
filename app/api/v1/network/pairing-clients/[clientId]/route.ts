import { revokeNetworkPairedClient } from '@/lib/network-home-base-server';
import { requireLocalWebAdminSession } from '@/lib/security/local-web-admin-session';

const reply = (body: unknown, status: number) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function DELETE(
    request: Request,
    { params }: { params: Promise<{ clientId: string }> },
) {
    try {
        const { clientId } = await params;
        const access = await requireLocalWebAdminSession(request, true);
        if (!access) return reply({ error: 'Unauthorized' }, 401);
        const persisted = await revokeNetworkPairedClient(clientId, {
            actorRef: access.session.userId, sourceSurface: 'web', expectedGeneration: access.generation,
        });
        if (persisted.conflict) {
            return reply({ error: 'Conflict', code: 'PAIRING_STATE_CONFLICT', message: 'Pairing state changed, retry.' }, 409);
        }
        return reply(persisted.result.value, persisted.result.status);
    } catch {
        return reply({ error: 'Failed to revoke paired client' }, 500);
    }
}
