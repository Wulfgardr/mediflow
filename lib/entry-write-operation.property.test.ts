import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import fc from 'fast-check';

const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-pbt-entry-ops-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';

const { dbServer, openDbServer } = await import('./db-server.ts');
const { readSqliteArchiveGeneration } = await import('./archive-generation.ts');
const { createEntryOperation, updateEntryOperation } = await import('./entry-write-operation.ts');
const { auditEvents, ambulatories, entries, entryRevisions, patients, patientsToAmbulatories, users } = await import('./schema.ts');

openDbServer();

const ARCHIVE_GEN = readSqliteArchiveGeneration(dbServer.$client);
const ACTOR_ID = 'user-pbt-1';
const AMBULATORY_ID = 'amb-pbt-1';
const PATIENT_ID = 'pat-pbt-1';
const FIXED_DATE = new Date('2026-06-15T10:00:00.000Z');

const DEFAULT_SEED = 2026112961;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 30);

type ModelEntry = {
    version: number;
    title: string;
    content: string;
    revisions: Array<{ version: number; title: string; content: string }>;
};

type Model = {
    entries: Map<string, ModelEntry>;
    auditCount: number;
};

type RealSystem = {
    runPrefix: string;
    seq: number;
};

function makeSealed(tag: string): string {
    const iv = Buffer.from('0123456789ab').toString('base64');
    const data = Buffer.from(`synthetic-${tag}`).toString('base64');
    return `ENC:${iv}:${data}`;
}

function makeAudit(seq: number) {
    return {
        archiveGeneration: ARCHIVE_GEN,
        actorType: 'user' as const,
        actorRef: ACTOR_ID,
        sourceSurface: 'web' as const,
        requestId: `req-pbt-${seq}`,
        flags: [],
    };
}

function countAuditForPrefix(prefix: string): number {
    const rows = dbServer.select({ subjectRef: auditEvents.subjectRef }).from(auditEvents).all();
    return rows.filter((r) => typeof r.subjectRef === 'string' && r.subjectRef.startsWith(prefix)).length;
}

class CreateCmd implements fc.Command<Model, RealSystem> {
    readonly slot: string;
    readonly title: string;
    readonly content: string;
    readonly mode: 'web' | 'network';

    constructor(slot: string, title: string, content: string, mode: 'web' | 'network') {
        this.slot = slot;
        this.title = title;
        this.content = content;
        this.mode = mode;
    }

    check(): boolean {
        return true;
    }

    run(model: Model, real: RealSystem): void {
        real.seq += 1;
        const entryId = `${real.runPrefix}-${this.slot}`;
        const existing = model.entries.get(entryId);
        const result = createEntryOperation({
            patientId: PATIENT_ID,
            id: entryId,
            mode: this.mode,
            scopeAmbulatoryId: AMBULATORY_ID,
            changedFields: ['title', 'content'],
            audit: makeAudit(real.seq),
            values: {
                id: entryId,
                patientId: PATIENT_ID,
                type: 'visit',
                date: FIXED_DATE,
                title: this.title,
                content: this.content,
                setting: 'ambulatory',
                metadata: null,
                attachments: null,
                deletedAt: null,
                version: 1,
                createdAt: FIXED_DATE,
            },
        });

        if (!existing) {
            assert.equal(result.status, 201);
            model.entries.set(entryId, {
                version: 1,
                title: this.title,
                content: this.content,
                revisions: [],
            });
            model.auditCount += 1;
        } else if (
            this.mode === 'network'
            && existing.title === this.title
            && existing.content === this.content
        ) {
            assert.equal(result.status, 200);
            assert.equal(result.value.idempotent, true);
        } else {
            assert.equal(result.status, 409);
        }

        const row = dbServer.select().from(entries).where(eq(entries.id, entryId)).get();
        const expected = model.entries.get(entryId)!;
        assert.ok(row !== undefined);
        assert.equal(row.version, expected.version);
        assert.equal(row.title, expected.title);
        assert.equal(row.content, expected.content);
        assert.equal(countAuditForPrefix(real.runPrefix), model.auditCount);
    }

    toString(): string {
        return `Create(${this.slot},${this.mode})`;
    }
}

class UpdateCmd implements fc.Command<Model, RealSystem> {
    readonly slot: string;
    readonly versionOffset: number;
    readonly newTitle: string;
    readonly newContent: string;
    readonly denied: boolean;

    constructor(slot: string, versionOffset: number, newTitle: string, newContent: string, denied: boolean) {
        this.slot = slot;
        this.versionOffset = versionOffset;
        this.newTitle = newTitle;
        this.newContent = newContent;
        this.denied = denied;
    }

    check(model: Readonly<Model>): boolean {
        return model.entries.size > 0;
    }

    run(model: Model, real: RealSystem): void {
        real.seq += 1;
        const entryId = `${real.runPrefix}-${this.slot}`;
        const existing = model.entries.get(entryId);
        const expectedVersion = existing ? existing.version + this.versionOffset : 1;

        const result = updateEntryOperation({
            patientId: PATIENT_ID,
            entryId,
            expectedVersion,
            mode: 'web',
            request: new Request('http://localhost/', { headers: { 'x-mediflow-read-proofs': [existing?.title, existing?.content]
                .map(value => createHash('sha256').update(value ?? '').digest('hex')).join(' ') } }),
            changedFields: ['title', 'content'],
            audit: makeAudit(real.seq),
            authorizeCommit: this.denied ? () => ({ status: 403, value: { error: 'Denied' } }) : undefined,
            values: {
                title: this.newTitle,
                content: this.newContent,
            },
        });

        if (this.denied) {
            assert.equal(result.status, 403);
        } else if (!existing) {
            assert.equal(result.status, 404);
        } else if (expectedVersion !== existing.version) {
            assert.equal(result.status, 409);
        } else {
            assert.equal(result.status, 200);
            const changed = this.newTitle !== existing.title || this.newContent !== existing.content;
            if (changed) {
                existing.revisions.push({
                    version: existing.version,
                    title: existing.title,
                    content: existing.content,
                });
            }
            existing.version += 1;
            existing.title = this.newTitle;
            existing.content = this.newContent;
            model.auditCount += 1;
        }

        if (existing) {
            const row = dbServer.select().from(entries).where(eq(entries.id, entryId)).get();
            assert.ok(row !== undefined);
            assert.equal(row.version, existing.version);
            assert.equal(row.title, existing.title);
            assert.equal(row.content, existing.content);

            const revs = dbServer.select().from(entryRevisions).where(eq(entryRevisions.entryId, entryId)).all();
            assert.equal(revs.length, existing.revisions.length);
            for (let i = 0; i < existing.revisions.length; i += 1) {
                assert.equal(revs[i].version, existing.revisions[i].version);
                assert.equal(revs[i].title, existing.revisions[i].title);
                assert.equal(revs[i].content, existing.revisions[i].content);
            }
        }

        assert.equal(countAuditForPrefix(real.runPrefix), model.auditCount);
    }

    toString(): string {
        return `Update(${this.slot},off=${this.versionOffset},denied=${this.denied})`;
    }
}

test('property (D02/D08): diary create, idempotent replay, version conflict, denial, and revision history match the in-memory model', (t) => {
    t.after(() => {
        dbServer.$client.close();
        rmSync(dataDir, { recursive: true, force: true });
    });

    for (const sourceSurface of ['api', 'agent'] as const) {
        const id = 'dx1.' + crypto.randomUUID();
        const base = { patientId: PATIENT_ID, changedFields: ['title'], audit: { ...makeAudit(0), sourceSurface },
            mode: sourceSurface === 'agent' ? 'web' as const : 'v1' as const };
        assert.equal(createEntryOperation({ ...base, id, values: { id, patientId: PATIENT_ID, date: FIXED_DATE, type: 'note', title: 'Sintetico', content: 'Testo' } }).status, 409);
        assert.equal(updateEntryOperation({ ...base, entryId: id, expectedVersion: 1, values: { deletedAt: FIXED_DATE } }).status, 409);
    }
    dbServer.insert(users).values({
        id: ACTOR_ID,
        username: 'synthetic-pbt-clinician',
        displayName: 'Medico Sintetico',
        passwordHash: 'synthetic-hash',
        encryptedMasterKey: 'synthetic-key',
        salt: 'synthetic-salt',
        role: 'admin',
        createdAt: FIXED_DATE,
    }).onConflictDoNothing().run();

    dbServer.insert(ambulatories).values({
        id: AMBULATORY_ID,
        name: 'Ambulatorio Sintetico',
        createdAt: FIXED_DATE,
    }).onConflictDoNothing().run();

    dbServer.insert(patients).values({
        id: PATIENT_ID,
        firstName: 'Persona',
        lastName: 'Sintetica',
        taxCode: 'DEMOCASE0000001X',
        createdAt: FIXED_DATE,
        updatedAt: FIXED_DATE,
    }).onConflictDoNothing().run();

    dbServer.insert(patientsToAmbulatories).values({
        patientId: PATIENT_ID,
        ambulatoryId: AMBULATORY_ID,
        assignedAt: FIXED_DATE,
    }).onConflictDoNothing().run();

    const slotArb: fc.Arbitrary<string> = fc.constantFrom('a', 'b');
    const titleArb: fc.Arbitrary<string> = fc.constantFrom(makeSealed('t1'), makeSealed('t2'), makeSealed('t3'));
    const contentArb: fc.Arbitrary<string> = fc.constantFrom(makeSealed('c1'), makeSealed('c2'), makeSealed('c3'));

    const cmdArb: fc.Arbitrary<fc.Command<Model, RealSystem>> = fc.oneof(
        fc.tuple(slotArb, titleArb, contentArb, fc.constantFrom<'web' | 'network'>('web', 'network'))
            .map(([s, ti, co, m]) => new CreateCmd(s, ti, co, m)),
        fc.tuple(slotArb, fc.constantFrom(-1, 0, 1), titleArb, contentArb, fc.boolean())
            .map(([s, off, ti, co, d]) => new UpdateCmd(s, off, ti, co, d)),
    );

    let runIdx = 0;
    fc.assert(
        fc.property(fc.commands([cmdArb], { maxCommands: 12 }), (cmds) => {
            runIdx += 1;
            const setup = () => ({
                model: { entries: new Map<string, ModelEntry>(), auditCount: 0 },
                real: { runPrefix: `pbt-run-${runIdx}`, seq: 0 },
            });
            fc.modelRun(setup, cmds);
        }),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 10000 },
    );
});
