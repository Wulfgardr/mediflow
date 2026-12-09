import 'server-only';

import { ProfileQueryError, type ProfileQuery, type ProfileResult } from '../../packages/patient-profile-contracts/src/query.ts';
import { PATIENT_PROFILE_QUERY_IPC_SCHEMA_V1, decodePatientProfileQueryIpcFrameV1,
  encodePatientProfileQueryIpcFrameV1 } from
  '../../packages/aip/src/patient-profile-query-ipc.ts';
import { createSupervisorWebRequestPort, type SupervisorWebRequestSources } from './supervisor-web-request-port.ts';

const OPERATION = 'patient-profile.read.v1';

function unavailable(options?: ErrorOptions): Error { return new ProfileQueryError('query_unavailable', options); }

/** Supervisor-owned request/result correlation for the private read-only Web channel. */
export function createPatientProfileQuerySupervisorPortV1(sources: SupervisorWebRequestSources) {
  const issued = new Set<string>();
  const port = createSupervisorWebRequestPort(sources, {
    schemaVersion: PATIENT_PROFILE_QUERY_IPC_SCHEMA_V1,
    requestRefPrefix: 'ppqr_',
    resultType: 'query_result',
    unavailable,
    encodeRequest: (requestRef, input) => encodePatientProfileQueryIpcFrameV1({
      schemaVersion: PATIENT_PROFILE_QUERY_IPC_SCHEMA_V1, type: 'query', requestRef, operationId: OPERATION, input }),
    decode: decodePatientProfileQueryIpcFrameV1,
    admitRequestRef: (requestRef) => {
      if (issued.has(requestRef) || issued.size >= 256) throw unavailable();
      issued.add(requestRef);
    },
  });
  const executeProfileQuery = (input: ProfileQuery, signal?: AbortSignal): Promise<ProfileResult> =>
    port.request(input, signal).then(frame => {
      if (frame.type !== 'query_result') throw unavailable();
      if (frame.outcome === 'denied') throw new ProfileQueryError(frame.denialCode);
      return frame.result;
    });
  return Object.freeze({ executeProfileQuery, acceptWebFrame: port.acceptWebFrame, close: port.close });
}
