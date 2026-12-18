import { toApiV1IsoString as toIsoString } from './api-v1-route-helpers';
import { desc } from 'drizzle-orm';
import { dbServer } from '@/lib/db-server';
import { ambulatories } from '@/lib/schema';
import type { AmbulatorySummary } from '@/lib/api/v1/types';

export async function listAmbulatorySummaries(): Promise<AmbulatorySummary[]> {
    const rows = await dbServer.select().from(ambulatories).orderBy(desc(ambulatories.isDefault));
    return rows.map(({ id, name, address, parentId, type, description, isDefault, version, createdAt }) => ({
        id, name, address, parentId, type, description, isDefault, version,
        createdAt: toIsoString(createdAt),
        }));
}
