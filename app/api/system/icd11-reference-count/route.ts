import { dbServer } from '@/lib/db-server';
import { countIcd11WithoutReferences, type Icd11ReferenceCountSource } from '@/lib/icd11-reference-count';
import { isSealedValue } from '@/lib/network-patient-lifecycle';
import { activePatients } from '@/lib/patient-lifecycle';
import { patients } from '@/lib/schema';
import { requireSession, forbiddenResponse, unauthorizedResponse } from '@/lib/security/server-auth';
import { isWebAdminSession } from '@/lib/security/server-auth-policy';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };

export async function GET() {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    if (!isWebAdminSession(session)) return forbiddenResponse();

    try {
        const source: Icd11ReferenceCountSource = { plainCount: 0, encryptedLists: [] };
        const rows = dbServer.select({ diagnoses: patients.diagnoses }).from(patients).where(activePatients()).all();
        for (const { diagnoses } of rows) {
            if (diagnoses === null) continue;
            if (isSealedValue(diagnoses)) source.encryptedLists.push(diagnoses);
            else source.plainCount += countIcd11WithoutReferences(diagnoses);
        }
        return Response.json(source, { headers });
    } catch {
        return Response.json({ error: 'icd11_count_unavailable' }, { status: 503, headers });
    }
}
