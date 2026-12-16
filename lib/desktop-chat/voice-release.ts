import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { isEncryptedFieldValue } from '../locked-field-guard';
import { clinicalDayInRome } from '../clinical-date';
import { reviewedVisitSource, type KnownDrug } from '../local-voice/reviewed-visit-source';
import { localVoiceSubject, type LocalVoiceBridge, type LocalVoiceReply } from '../local-voice/web-bridge';
import type { VoiceVisit } from '../local-voice/visit';
import { relativeDay, type CatalogContains, type VisitSegment } from './release-contract';

export type VoiceSource = Readonly<{ patientId: string; voiceId: string; ref: string; candidates: VisitSegment[]; unrepresented: boolean }>;
type Entry = VoiceSource & { retired: boolean; referenceDay: number };

const runtime = globalThis as typeof globalThis & { mediflowDesktopVoiceSources?: Map<string, Entry> };
const sources = runtime.mediflowDesktopVoiceSources ??= new Map<string, Entry>();
const body = z.strictObject({ subject: z.string().max(128), text: z.string().min(1).max(64_000).nullable(), day: z.iso.date().optional() });
const recordedOffset = relativeDay.max(0);
export const desktopToday = () => Date.parse(clinicalDayInRome()) / 86_400_000;
const PATIENT = /^paziente:(.+)$/u;

function retire(webSession: string, entry: Entry) {
    entry.retired = true;
    if (sources.get(webSession) === entry) sources.delete(webSession);
}

export function withdrawVoiceSource(webSession: string, voiceId: string) {
    const entry = sources.get(webSession);
    if (entry?.voiceId === voiceId) retire(webSession, entry);
}

export function readVoiceSource(webSession: string): VoiceSource | null {
    const entry = sources.get(webSession);
    return entry?.referenceDay === desktopToday() && !entry.retired ? entry : null;
}

function knownDrugs(db: Database.Database, patientId: string, contains: CatalogContains): KnownDrug[] {
    const rows = db.prepare('SELECT drug_name,active_principle,atc FROM therapies WHERE patient_id=? AND deleted_at IS NULL AND atc IS NOT NULL')
        .all(patientId) as { drug_name: string; active_principle: string | null; atc: string }[];
    const names = new Map<string, Set<string>>();
    for (const row of rows.filter(row => contains('ATC', row.atc))) {
        const known = names.get(row.atc) ?? names.set(row.atc, new Set()).get(row.atc)!;
        for (const name of [row.drug_name, row.active_principle]) if (name && !isEncryptedFieldValue(name)) known.add(name);
    }
    return [...names].map(([atc, known]) => ({ atc, names: [...known] }));
}

export async function shareVoiceSource(db: Database.Database, bridge: LocalVoiceBridge, caller: VoiceVisit, voiceId: string,
    input: unknown, contains: CatalogContains): Promise<LocalVoiceReply> {
    const parsed = body.safeParse(input);
    const subject = parsed.success ? localVoiceSubject(parsed.data.subject) : null;
    const patientId = subject ? PATIENT.exec(subject)?.[1] : undefined;
    if (!parsed.success || !subject) return { status: 400, body: { error: 'request' } };
    if (!patientId) return { status: 409, body: { error: 'subject-mismatch' } };
    if (parsed.data.text === null) {
        withdrawVoiceSource(caller.session, voiceId);
        return { status: 204, body: null };
    }
    const patient = db.prepare('SELECT 1 FROM patients WHERE id=? AND deleted_at IS NULL AND NOT is_archived').get(patientId);
    if (!patient) return { status: 409, body: { error: 'subject-mismatch' } };
    withdrawVoiceSource(caller.session, voiceId);
    const referenceDay = desktopToday();
    const offset = recordedOffset.safeParse(parsed.data.day ? Date.parse(parsed.data.day) / 86_400_000 - referenceDay : 0);
    if (!offset.success) return { status: 422, body: { error: 'voice-day' } };
    const derived = reviewedVisitSource(parsed.data.text, knownDrugs(db, patientId, contains), contains, offset.data);
    if (!derived.candidates.length) return { status: 422, body: { error: 'no-facts' } };
    const entry: Entry = { patientId, voiceId, referenceDay, ref: randomBytes(16).toString('hex'), ...derived, retired: false };
    const reply = await bridge.reviewed(caller, voiceId, subject, () => retire(caller.session, entry));
    if (reply.status !== 200 || entry.retired) return reply.status === 200 ? { status: 409, body: { error: 'review-required' } } : reply;
    const previous = sources.get(caller.session);
    if (previous) retire(caller.session, previous);
    sources.set(caller.session, entry);
    return { status: 204, body: null };
}
