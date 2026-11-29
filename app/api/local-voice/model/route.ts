import { requestLocalVoiceModel } from '@/lib/local-voice/model-install.mjs';
import { localVoiceCaller, voiceReply } from '@/lib/local-voice/web-request';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
    const caller = await localVoiceCaller(request);
    if (caller instanceof Response) return caller;
    return voiceReply({ status: 200, body: await requestLocalVoiceModel('read') });
}

export async function POST(request: Request): Promise<Response> {
    const caller = await localVoiceCaller(request);
    if (caller instanceof Response) return caller;
    const body = await request.json().catch(() => null) as { command?: unknown } | null;
    if (!body || Object.keys(body).join(',') !== 'command' || (body.command !== 'start' && body.command !== 'cancel')) {
        return voiceReply({ status: 400, body: { error: 'request' } });
    }
    return voiceReply({ status: 202, body: await requestLocalVoiceModel(body.command) });
}
