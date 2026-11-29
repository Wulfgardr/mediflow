import crypto from 'node:crypto';

export const LOCAL_VOICE_MODEL_REQUEST = 'mediflow-local-voice-model-request';
export const LOCAL_VOICE_MODEL_RESULT = 'mediflow-local-voice-model-result';
export const LOCAL_VOICE_MODEL_COMMANDS = Object.freeze(['read', 'start', 'cancel']);
const PHASES = new Set(['idle', 'running', 'done', 'failed', 'cancelled', 'unavailable']);

/** @typedef {{ phase: string, received: number, total: number, reason: string | null, plan?: { status: string, total: number, source: string } }} LocalVoiceModelState */

/** @param {unknown} frame @returns {LocalVoiceModelState | null} */
export function readLocalVoiceModelState(frame) {
  if (!frame || typeof frame !== 'object') return null;
  const { phase, received, total, reason, plan } = /** @type {Record<string, unknown>} */ (frame);
  if (typeof phase !== 'string' || !PHASES.has(phase) || !Number.isSafeInteger(received) || !Number.isSafeInteger(total)) return null;
  const state = { phase, received: Number(received), total: Number(total), reason: typeof reason === 'string' ? reason : null };
  if (plan && typeof plan === 'object') {
    const value = /** @type {Record<string, unknown>} */ (plan);
    if (typeof value.status === 'string' && Number.isSafeInteger(value.total) && typeof value.source === 'string') {
      return { ...state, plan: { status: value.status, total: Number(value.total), source: value.source } };
    }
  }
  return state;
}

/**
 * Asks the launcher that started this Web runtime. Without the launcher there is no installer: the state says so.
 * @param {'read' | 'start' | 'cancel'} command @param {NodeJS.Process} [channel] @param {number} [timeoutMs]
 * @returns {Promise<LocalVoiceModelState>}
 */
export function requestLocalVoiceModel(command, channel = process, timeoutMs = 4000) {
  const unavailable = { phase: 'unavailable', received: 0, total: 0, reason: 'launcher' };
  if (!LOCAL_VOICE_MODEL_COMMANDS.includes(command) || !channel.connected || typeof channel.send !== 'function') return Promise.resolve(unavailable);
  const requestId = crypto.randomUUID();
  return new Promise(resolve => {
    const finish = value => { clearTimeout(timer); channel.off('message', receive); resolve(value); };
    const receive = frame => {
      if (frame?.type === LOCAL_VOICE_MODEL_RESULT && frame.requestId === requestId) finish(readLocalVoiceModelState(frame) ?? unavailable);
    };
    const timer = setTimeout(() => finish(unavailable), timeoutMs);
    channel.on('message', receive);
    channel.send({ type: LOCAL_VOICE_MODEL_REQUEST, requestId, command }, error => { if (error) finish(unavailable); });
  });
}
