import { localVoiceBridge } from '@/lib/local-voice/web-bridge';
import { localVoiceVisitCaller, voiceReply } from '@/lib/local-voice/web-request';

export const runtime = 'nodejs';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
    const caller = await localVoiceVisitCaller(request);
    if (caller instanceof Response) return caller;
    const { id } = await params;
    const body = await request.json().catch(() => null) as { subject?: unknown; command?: unknown; consentForRecording?: unknown; reviewedSha256?: unknown } | null;
    if (!body || typeof body !== 'object') return voiceReply({ status: 400, body: { error: 'request' } });
    if (body.command === 'prepare-model-text') {
        return voiceReply(await localVoiceBridge().prepareModel(caller, id, body.subject, body.consentForRecording, body.reviewedSha256));
    }
    return voiceReply(await localVoiceBridge().command(caller, id, body.subject, body.command));
}
