import { sql, eq } from 'drizzle-orm';
import type { dbServer } from './db-server';
import { BACKUP_SCHEDULER_SETTINGS_KEY, readBackupSchedulerStateFromValue } from './backup-scheduler';
import { settings } from './schema';

export function statoArchivio(archivio: typeof dbServer) {
    return archivio.transaction(tx => {
        const { byteArchivio, allegati, byteAllegati } = tx.get<{ byteArchivio: number; allegati: number; byteAllegati: number }>(sql`
            SELECT (SELECT page_count FROM pragma_page_count) * (SELECT page_size FROM pragma_page_size) AS byteArchivio,
            count(*) AS allegati, coalesce(sum(size), 0) AS byteAllegati FROM attachments`);
        const controllo = tx.get<{ integrity_check: string }>(sql`PRAGMA integrity_check`);
        const valore = tx.select({ value: settings.value }).from(settings).where(eq(settings.key, BACKUP_SCHEDULER_SETTINGS_KEY)).get();
        const { run } = readBackupSchedulerStateFromValue(valore?.value ?? null);
        return { byteArchivio, allegati, byteAllegati, integrita: controllo?.integrity_check === 'ok' ? 'ok' : 'errore',
            ultimoBackup: run.lastRunStatus === 'success' ? run.lastRunAt : null };
    });
}
