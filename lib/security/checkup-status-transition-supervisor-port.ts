import 'server-only';

import { CHECKUP_STATUS_TRANSITION_IPC_SCHEMA_V1, decodeCheckupStatusTransitionIpcFrameV1,
  encodeCheckupStatusTransitionIpcFrameV1 } from
  '../../packages/aip/src/checkup-status-transition-ipc.ts';
import { createSupervisorWebRequestPort, type SupervisorWebRequestSources } from './supervisor-web-request-port.ts';

const OPERATION = 'mediflow.patient.checkup.status.transition.v1';

/** Supervisor-owned request/result correlation for the private proposal-only Web channel. */
export function createCheckupStatusTransitionSupervisorPortV1(sources: SupervisorWebRequestSources) {
  const port = createSupervisorWebRequestPort(sources, {
    schemaVersion: CHECKUP_STATUS_TRANSITION_IPC_SCHEMA_V1,
    requestRefPrefix: 'hcqr_',
    resultType: 'preview_result',
    unavailable: (options) => new Error('checkup_preview_unavailable', options),
    encodeRequest: (requestRef, input) => encodeCheckupStatusTransitionIpcFrameV1({
      schemaVersion: CHECKUP_STATUS_TRANSITION_IPC_SCHEMA_V1, type: 'preview', requestRef, operationId: OPERATION, input }),
    decode: decodeCheckupStatusTransitionIpcFrameV1,
  });
  return Object.freeze({ preview: port.request, acceptWebFrame: port.acceptWebFrame, close: port.close });
}
