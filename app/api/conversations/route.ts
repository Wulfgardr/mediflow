import { rejectLockedFieldWrite } from '@/lib/locked-field-write-admission';
import { archiveReplacementResponse } from '@/lib/api-error-response';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { NextResponse } from 'next/server';
import { dbServer } from '@/lib/db-server';
import { conversations } from '@/lib/schema';
import { desc } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';
import { conversationCreateSchema } from '@/lib/api-schemas/conversations';
import { parseApiBody } from '@/lib/api-schemas/parse';

export async function GET() {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();

    try {
        const data = await dbServer.select().from(conversations).orderBy(desc(conversations.updatedAt));
        return NextResponse.json(data);
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        return NextResponse.json({ error: "Failed" }, { status: 500 });
    }
}

export async function POST(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const archiveDenial = archiveWriteRequestDenial(request, session);
    if (archiveDenial) return archiveDenial;

    try {
        const rawBody = await request.json();
        const parsedBody = parseApiBody(conversationCreateSchema, rawBody);
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.data;
        const refused = rejectLockedFieldWrite('conversations', body);
        if (refused) return NextResponse.json(refused.value, { status: refused.status });
        await dbServer.insert(conversations).values({
            id: body.id || uuidv4(),
            title: body.title,
            isDeleted: false,
            updatedAt: new Date(),
            createdAt: new Date()
        });
        return NextResponse.json({ success: true });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        return NextResponse.json({ error: "Create Failed" }, { status: 500 });
    }
}
