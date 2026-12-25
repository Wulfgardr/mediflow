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
type TagContext = { sessionId: string; generation: string; selected: string | null; ambulatory: string | null;
    revision: PublicAppRevisionSummary };

const MAX_REMEMBERED_TAGS = 32;
let remembered = { generation: '', tags: new Map<string, string>() };

export function workspaceListTag(url: URL, body: string, context: TagContext) {
    const digest = createHash('sha256').update(JSON.stringify([url.pathname, url.search, context])).update(body);
    return `W/"${digest.digest('base64url')}"`;
}

function rememberedTags(generation: string) {
    if (remembered.generation !== generation) remembered = { generation, tags: new Map() };
    return remembered.tags;
}

const matches = (request: Request, etag?: string): etag is string => Boolean(request.headers.get('If-None-Match')?.split(',')
    .some(tag => tag.trim().replace(/^W\//u, '') === etag?.slice(2)));
const notModified = (etag: string) => new Response(null, { status: 304, headers: { 'Cache-Control': 'private, no-store', ETag: etag } });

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
        if (session.expiresAt <= Date.now()) return unauthorizedResponse();
        const context: TagContext = { sessionId: session.id, generation, selected, ambulatory, revision: getPublicAppRevisionSummary() };
        const tags = rememberedTags(generation);
        const key = JSON.stringify([url.pathname, url.search, context, changes]);
        const known = tags.get(key);
        if (matches(request, known)) return notModified(known);
        const body = JSON.stringify(readRows(tx, ambulatory));
        const etag = workspaceListTag(url, body, context);
        tags.delete(key);
        tags.set(key, etag);
        if (tags.size > MAX_REMEMBERED_TAGS) tags.delete(tags.keys().next().value!);
        if (session.expiresAt <= Date.now()) return unauthorizedResponse();
        return matches(request, etag)
            ? notModified(etag)
            : new Response(body, { headers: { 'Cache-Control': 'private, no-store', ETag: etag, 'Content-Type': 'application/json' } });
    });
}
