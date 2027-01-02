import type Database from 'better-sqlite3';
import type { AgentCassetteIndexEntry, AgentCassetteIndexPage } from './agent-visit-application-contract';

export const AGENT_CASSETTE_COMPLETE = 'cassette_complete';
export const correctionOpened = 'agent.cassette.correction.opened';
export const superseded = 'agent.cassette.superseded';
export const visitDiscarded = 'agent.visit.discarded';
export const desktopChatDeposit = 'desktop_chat_deposit';

export const pendingCassetteVisibility = `NOT EXISTS (
    SELECT 1 FROM audit_events AS event
    WHERE +event.actor_ref=cassette.actor_ref AND event.subject_ref=cassette.id
    AND event.subject_type='agent_operation' AND event.proposer_ref=cassette.agent_ref
    AND event.outcome='success' AND event.source_surface='agent'
    AND (event.event_type='${superseded}' OR (cassette.status='open' AND event.event_type='${correctionOpened}'))
)`;

const pendingVisit = `${pendingCassetteVisibility} AND NOT EXISTS (
        SELECT 1 FROM audit_events AS event
        WHERE +event.actor_ref=cassette.actor_ref
        AND event.subject_type='agent_operation' AND event.subject_ref=cassette.id
        AND event.proposer_ref=cassette.agent_ref AND event.mandate_ref=cassette.mandate_ref
        AND event.outcome='success' AND event.source_surface='agent'
        AND (event.event_type IN ('agent.visit.decided','${visitDiscarded}') OR (event.event_type='agent.visit.applied' AND EXISTS (SELECT 1 FROM json_each(
            CASE WHEN json_valid(event.redacted_metadata) THEN event.redacted_metadata ELSE '{}' END, '$.flags'
        ) WHERE value='${AGENT_CASSETTE_COMPLETE}')))
    )`;

export function pendingAgentVisitCount(database: Database.Database, actorRef: string, generation: string, agentRef: string): number {
    return database.prepare(`SELECT count(*) FROM agent_cassettes AS cassette
        WHERE cassette.actor_ref=? AND cassette.archive_generation=? AND cassette.agent_ref=? AND cassette.status='closed'
        AND ${pendingVisit}`).pluck().get(actorRef, generation, agentRef) as number;
}

export function readAgentCassetteIndex(database: Database.Database, actorRef: string, after: string | null): AgentCassetteIndexPage {
    const pageSize = 64;
    const rows = database.prepare(`SELECT cassette.id, cassette.archive_generation AS archiveGeneration, cassette.status,
        cassette.revision, cassette.deposited_at AS depositedAt
        FROM agent_cassettes AS cassette WHERE cassette.actor_ref=? AND ${pendingVisit}
        AND (? IS NULL OR (cassette.deposited_at, cassette.id) >
            (SELECT cursor.deposited_at, cursor.id FROM agent_cassettes AS cursor WHERE cursor.actor_ref=? AND cursor.id=?))
        ORDER BY cassette.deposited_at, cassette.id LIMIT ?`)
        .all(actorRef, after, actorRef, after, pageSize + 1) as AgentCassetteIndexEntry[];
    const visits = rows.slice(0, pageSize);
    return { visits, next: rows.length > pageSize ? visits.at(-1)!.id : null };
}
