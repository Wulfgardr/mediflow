import { captureApiReadSession } from './api-table-response';
import { db } from './db';
import type { RestoreReceipt } from './backup-restore-receipt';

const storageKey = 'mediflow.pending-restore-receipt';
const restoreId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const checksum = /^[a-f0-9]{64}$/u;

export function pendingRestoreReceipt(): string | null {
    if (typeof window === 'undefined') return null;
    const value = window.sessionStorage.getItem(storageKey);
    return value && restoreId.test(value) ? value : null;
}

export function rememberRestoreReceipt(id: string): void {
    if (restoreId.test(id)) window.sessionStorage.setItem(storageKey, id);
}

export function forgetRestoreReceipt(id: string): void {
    if (pendingRestoreReceipt() === id) window.sessionStorage.removeItem(storageKey);
}

type ReceiptRead =
    | { status: 'found'; receipt: RestoreReceipt }
    | { status: 'absent' | 'locked' };

export async function readWebRestoreReceipt(id: string): Promise<ReceiptRead> {
    if (!restoreId.test(id)) throw new Error('Invalid restore reference');
    const { signal, assertCurrent } = captureApiReadSession(() => db.getSessionReadSignal());
    const response = await fetch(`/api/system/backup-restore/receipts/${id}`, { cache: 'no-store', signal });
    assertCurrent();
    if (response.status === 401) return { status: 'locked' };
    if (response.status === 404) return { status: 'absent' };
    if (!response.ok) throw new Error('Restore receipt unavailable');
    const receipt: Partial<RestoreReceipt> | null = await response.json();
    assertCurrent();
    if (receipt?.id !== id || typeof receipt.completedAt !== 'string' || !Number.isFinite(Date.parse(receipt.completedAt))
        || typeof receipt.sourceChecksum !== 'string' || !checksum.test(receipt.sourceChecksum)
        || typeof receipt.archiveGeneration !== 'string' || !restoreId.test(receipt.archiveGeneration)
        || typeof receipt.excludedRetiredPatients !== 'number' || !Number.isSafeInteger(receipt.excludedRetiredPatients)
        || receipt.excludedRetiredPatients < 0) throw new Error('Invalid restore receipt');
    return { status: 'found', receipt: receipt as RestoreReceipt };
}
