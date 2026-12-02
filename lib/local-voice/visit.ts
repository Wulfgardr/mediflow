export const LOCAL_VOICE_VISIT_HEADER = 'x-mediflow-voice-visit';

export type VoiceVisit = Readonly<{ session: string; visit: string }>;

export function voiceVisitId(value: string | null): value is string {
    return value !== null && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
}

export function localVoiceHost(hostname: string): boolean {
    return ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}
