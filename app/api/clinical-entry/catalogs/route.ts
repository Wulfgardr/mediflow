import { apiInternalError } from '@/lib/api-error-response';
import { readClinicalEntryCatalogs } from '@/lib/clinical-entry-catalogs-server';
import { requireSession } from '@/lib/security/server-auth';

export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'no-store' };

export async function GET(): Promise<Response> {
    try {
        const session = await requireSession();
        if (!session) return Response.json({ code: 'UNAUTHENTICATED' }, { status: 401, headers });
        return Response.json(readClinicalEntryCatalogs(), { headers });
    } catch (error) {
        return apiInternalError('GET clinical-entry catalogs', error);
    }
}
