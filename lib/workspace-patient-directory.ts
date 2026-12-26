'use client';

import { clientAmbulatoryCookie, hasWorkspaceListValidator } from './workspace-list-client';
import { withinReadLimit } from './api-table-response';
import { db } from './db';
import { subscribeDbChange } from './live-query';
import { captureClientAccountAuthority } from './security/client-auth-api';

const scope = ['patients', 'patients_to_ambulatories'];

export { clientAmbulatoryCookie } from './workspace-list-client';

type Directory = {
  session: AbortSignal;
  cookie: string | null;
  currentAuthority: () => boolean;
  promise: ReturnType<typeof db.patients.toArray>;
};

let pending: Directory | undefined;
let revision = 0;

function retireDirectory() {
  revision++;
  pending = undefined;
}

subscribeDbChange(retireDirectory, scope);
if (typeof window !== 'undefined') window.addEventListener('pagehide', retireDirectory);

export async function prefetchWorkspacePatientDirectory(signal: AbortSignal) {
  if (hasWorkspaceListValidator('/api/patients', '/api/patients?metadata=true', signal)) await readWorkspacePatientDirectory(signal);
}

export async function readWorkspacePatientDirectory(signal: AbortSignal) {
  const session = db.getSessionReadSignal();
  const currentAuthority = captureClientAccountAuthority();
  const cookie = clientAmbulatoryCookie();
  const readRevision = revision;
  const assertCurrent = () => {
    signal.throwIfAborted();
    session.throwIfAborted();
    if (!currentAuthority() || db.getSessionReadSignal() !== session
      || clientAmbulatoryCookie() !== cookie || readRevision !== revision) {
      throw new DOMException('Sessione di lettura scaduta.', 'AbortError');
    }
  };
  assertCurrent();
  if (pending?.session !== session || pending.cookie !== cookie || !pending.currentAuthority()) {
    const promise = withinReadLimit(session, bounded => db.patients.query({ metadataOnly: true }).toArray({ signal: bounded, rejectAuthUnavailable: true }))
      .finally(() => { if (pending?.promise === promise) pending = undefined; });
    pending = { session, cookie, currentAuthority, promise };
  }
  const rows = await pending.promise;
  assertCurrent();
  return rows;
}
