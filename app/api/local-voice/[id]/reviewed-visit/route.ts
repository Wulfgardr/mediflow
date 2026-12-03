import { openDbServer } from '@/lib/db-server';
import { shareVoiceSource } from '@/lib/desktop-chat/voice-release';
import { localVoiceBridge } from '@/lib/local-voice/web-bridge';
import { localVoiceVisitCaller, voiceReply } from '@/lib/local-voice/web-request';

export const runtime = 'nodejs';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
    const caller = await localVoiceVisitCaller(request);
    if (caller instanceof Response) return caller;
    const { id } = await params;
    const body = await request.json().catch(() => null);
    const db = openDbServer();
    return voiceReply(await shareVoiceSource(db, localVoiceBridge(), caller, id, body,
        (system, code) => system === 'ATC' && Boolean(db.prepare('SELECT 1 FROM drugs WHERE atc=? LIMIT 1').get(code))));
}
