import { bindSyntheticArchiveSessions } from '../../lib/security/web-auth-lifecycle-owner-test-fixture';
/* independent SQLite process for service prescription race tests. */
import { eq } from 'drizzle-orm';
import { dbServer } from '../../lib/db-server.ts';
import { patients } from '../../lib/schema.ts';
import { updateHostServicePrescription, updateHostServicePrescriptionItem } from '../../lib/service-prescription-write.ts';
import { storedReadProofs } from '../../lib/test-fixtures/read-proofs.ts';

const sessionId = `synthetic-child-${process.pid}`;
bindSyntheticArchiveSessions(sessionId);
const [mode, patientId, prescriptionId, itemId] = process.argv.slice(2);
if (!patientId || !prescriptionId || !itemId) throw new Error('Missing synthetic identifiers');
const read = new Request('http://localhost/test', { headers: { 'x-mediflow-read-proofs': storedReadProofs(dbServer.$client, 'service_prescriptions') } });
if (mode === 'update' || mode === 'receive') {
    process.stdout.write('READY\n');
    await new Promise<void>((resolve, reject) => {
        process.stdin.setEncoding('utf8');
        process.stdin.once('data', (value: string) => value === 'GO\n' ? resolve() : reject(new Error('Invalid synthetic barrier signal')));
    });
    try {
        const context = {
            id: prescriptionId,
            request: read,
            session: { id: sessionId, userId: 'synthetic-user', username: 'synthetic', role: 'admin', authChannel: 'web', createdAt: Date.now(), expiresAt: Date.now() + 60_000 },
        } as const;
        const result = mode === 'receive'
            ? await updateHostServicePrescriptionItem({ ...context, id: itemId }, { version: 3, patientId, reportAction: 'receive' })
            : await updateHostServicePrescription(context, { version: 3, serviceName: 'ENC:synthetic:race' });
        process.stdout.write(JSON.stringify(result));
    } catch (error) { process.stdout.write(JSON.stringify({ error: String(error) })); }
} else if (mode === 'tombstone') {
    dbServer.update(patients).set({ deletedAt: new Date('2026-05-03') }).where(eq(patients.id, patientId)).run();
    process.stdout.write(JSON.stringify({ status: 'tombstoned' }));
}
dbServer.$client.close();
