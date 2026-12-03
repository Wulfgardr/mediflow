import { apiInternalError } from '@/lib/api-error-response';
import { readClinicalEntryCatalogs, readClinicalEntryDiagnoses } from '@/lib/clinical-entry-catalogs-server';
import { requireSession } from '@/lib/security/server-auth';

export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'no-store' };

export async function GET(request: Request): Promise<Response> {
    try {
        const session = await requireSession();
        if (!session) return Response.json({ code: 'UNAUTHENTICATED' }, { status: 401, headers });
        const part = new URL(request.url).searchParams.get('part');
        if (part === null) return Response.json(readClinicalEntryCatalogs(), { headers });
        if (part === 'diagnoses') return Response.json(readClinicalEntryDiagnoses(), { headers });
        return Response.json({ code: 'UNKNOWN_CATALOG_PART' }, { status: 400, headers });
    } catch (error) {
        return apiInternalError('GET clinical-entry catalogs', error);
    }
}
