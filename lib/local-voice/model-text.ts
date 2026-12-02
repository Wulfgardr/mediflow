import { createHash } from 'node:crypto';
import { evaluateAndAuditEgress } from '../ai-egress-audit';
import { createRedactionSession } from '../ai-redaction-session';
import type { LocalVoiceReply } from './web-bridge';

export function prepareVoiceModelText(text: string, reviewedSha256: unknown): LocalVoiceReply {
    if (reviewedSha256 !== createHash('sha256').update(text).digest('hex')) {
        return { status: 409, body: { error: 'review-changed' } };
    }
    const denied = { status: 422, body: { error: 'redaction-unavailable' } };
    try {
        const session = createRedactionSession();
        try {
            const prepared = session.prepare({ text, entities: [] });
            const gate = evaluateAndAuditEgress({ text: prepared.redactedText, lane: 'local_voice' });
            if (gate.status !== 'allowed' || !gate.redactedText?.trim()) return denied;
            return { status: 200, body: { redactedText: gate.redactedText } };
        } finally { session.close(); }
    } catch { return denied; }
}
