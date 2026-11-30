import { rejectLockedFieldWrite } from '@/lib/locked-field-write-admission';
import { archiveReplacementResponse } from '@/lib/api-error-response';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { NextResponse } from 'next/server';
import { dbServer } from '@/lib/db-server';
import { messages } from '@/lib/schema';
import { eq, asc, desc } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';
import { normalizeStoredMessagePayload } from '@/lib/message-persistence';
import { definePlaintextSortColumns, parseListParams } from '@/lib/list-query-params';

const MESSAGE_SORT_COLUMNS = definePlaintextSortColumns('messages', {
    createdAt: messages.createdAt,
});

export async function GET(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();

    const { searchParams } = new URL(request.url);
    const conversationId = searchParams.get('conversationId');

    const parsed = parseListParams(searchParams, {
        table: 'messages',
        sortableColumns: Object.keys(MESSAGE_SORT_COLUMNS),
        defaultOrderBy: 'createdAt',
        defaultOrderDir: 'asc',
    });
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    const { limit, offset, orderBy, orderDir } = parsed.params;

    try {
        const whereClause = conversationId ? eq(messages.conversationId, conversationId) : undefined;

        const sortColumn = MESSAGE_SORT_COLUMNS[(orderBy ?? 'createdAt') as keyof typeof MESSAGE_SORT_COLUMNS];
        const orderExpr = orderDir === 'asc' ? asc(sortColumn) : desc(sortColumn);

        let query = dbServer.select().from(messages).where(whereClause).orderBy(orderExpr).$dynamic();
        if (typeof limit === 'number') query = query.limit(limit);
        if (typeof offset === 'number') query = query.offset(offset);

        const data = await query;
        return NextResponse.json(data);
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        return NextResponse.json({ error: "Failed to fetch messages" }, { status: 500 });
    }
}

export async function POST(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const archiveDenial = archiveWriteRequestDenial(request, session);
    if (archiveDenial) return archiveDenial;

    try {
        const body = await request.json();
        const refused = rejectLockedFieldWrite('messages', body);
        if (refused) return NextResponse.json(refused.value, { status: refused.status });
        const newId = body.id || uuidv4();
        const normalized = normalizeStoredMessagePayload(body as Record<string, unknown>);

        await dbServer.insert(messages).values({
            id: newId,
            conversationId: body.conversationId,
            role: body.role,
            content: body.content,
            metadata: normalized.metadata,
            attachmentType: normalized.attachmentType,
            attachmentBase64: normalized.attachmentBase64,
            createdAt: new Date()
        });

        return NextResponse.json({ id: newId }, { status: 201 });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        return NextResponse.json({ error: "Create Failed" }, { status: 500 });
    }
}
