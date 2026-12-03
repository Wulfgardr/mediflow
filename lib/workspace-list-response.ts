import 'server-only';

import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { dbServer } from './db-server';
import { ambulatories } from './schema';
import { getPublicAppRevisionSummary, type PublicAppRevisionSummary } from './app-revision';
import { archiveGenerationForSession, currentArchiveGeneration } from './security/archive-session-generation';
import { unauthorizedResponse, type ServerSession } from './security/server-auth';

type Transaction = Parameters<Parameters<typeof dbServer.transaction>[0]>[0];
type Changes = { local: number; external: number };

export function workspaceListTag(url: URL, body: string, context: {
    sessionId: string; generation: string; selected: string | null; ambulatory: string | null;
    revision: PublicAppRevisionSummary; changes: Changes;
}) {
    const digest = createHash('sha256').update(JSON.stringify([url.pathname, url.search, context])).update(body);
    return `W/"${digest.digest('base64url')}"`;
}

export function workspaceListResponse(
    request: Request,
    session: ServerSession,
    database: typeof dbServer,
    selected: string | null,
    readRows: (tx: Transaction, ambulatoryId: string | null) => unknown[],
) {
    const url = new URL(request.url);
    return database.transaction(tx => {
        const generation = currentArchiveGeneration();
        if (archiveGenerationForSession(session) !== generation) return unauthorizedResponse();
        const ambulatory = selected ?? tx.select({ id: ambulatories.id }).from(ambulatories)
            .where(eq(ambulatories.isDefault, true)).limit(1).get()?.id ?? null;
        const changes = tx.get<Changes>(
            sql`SELECT total_changes() AS local, data_version AS external FROM pragma_data_version`,
        );
        const body = JSON.stringify(readRows(tx, ambulatory));
        const etag = workspaceListTag(url, body, { sessionId: session.id, generation, selected, ambulatory,
            revision: getPublicAppRevisionSummary(), changes });
        const headers = { 'Cache-Control': 'private, no-store', ETag: etag };
        if (session.expiresAt <= Date.now()) return unauthorizedResponse();
        if (request.headers.get('If-None-Match')?.split(',').some(tag => tag.trim().replace(/^W\//u, '') === etag.slice(2))) {
            return new Response(null, { status: 304, headers });
        }
        return new Response(body, { headers: { ...headers, 'Content-Type': 'application/json' } });
    });
}
