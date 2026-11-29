'use client';

import { db } from '@/lib/db';
import { captureClientAccountAuthority } from '@/lib/security/client-auth-api';
import { clientAmbulatoryCookie } from '@/lib/workspace-patient-directory';

export type CockpitSnapshot<T> = { rows: T[]; isCurrent: () => boolean; retainOnRefresh: boolean };

export async function readCockpitRows<T>(
  read: (options: { signal: AbortSignal; rejectAuthUnavailable: true }) => Promise<T[]>,
  visibility: { valid: boolean },
): Promise<CockpitSnapshot<T>> {
  const signal = db.getSessionReadSignal();
  const authorityCurrent = captureClientAccountAuthority();
  const cookie = clientAmbulatoryCookie();
  const isCurrent = () => {
    try {
      return visibility.valid && !signal.aborted && db.getSessionReadSignal() === signal
        && authorityCurrent() && clientAmbulatoryCookie() === cookie;
    } catch { return false; }
  };
  const rows = await read({ signal, rejectAuthUnavailable: true });
  if (!isCurrent()) throw new Error('Cockpit read context changed.');
  return { rows, isCurrent, retainOnRefresh: cookie !== null };
}

