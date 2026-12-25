import test from 'node:test';
import assert from 'node:assert/strict';
import encryptedFields from './backup-encrypted-fields.json';
import { ENCRYPTED_COLUMNS_BY_TABLE } from './encrypted-columns';
import { observations, patients, therapies } from './schema';
import { definePlaintextSortColumns, parseCappedLimit, parseDateParam, parseListParams } from './list-query-params';

function sp(query: string): URLSearchParams {
    return new URLSearchParams(query);
}

const ENTRY_SPEC = {
    sortableColumns: ['date', 'createdAt', 'updatedAt'] as const,
    defaultOrderBy: 'date',
    defaultOrderDir: 'desc' as const,
};

test('no params yields defaults and backward-compatible shape', () => {
    const result = parseListParams(sp(''), ENTRY_SPEC);
    assert.ok(result.ok);
    assert.equal(result.params.limit, undefined);
    assert.equal(result.params.offset, undefined);
    assert.equal(result.params.orderBy, 'date');
    assert.equal(result.params.orderDir, 'desc');
    assert.equal(result.params.metadataOnly, false);
});

test('valid limit and offset parse to integers', () => {
    const result = parseListParams(sp('limit=50&offset=10'), ENTRY_SPEC);
    assert.ok(result.ok);
    assert.equal(result.params.limit, 50);
    assert.equal(result.params.offset, 10);
});

test('offset=0 with a limit is a valid explicit offset', () => {
    const result = parseListParams(sp('limit=10&offset=0'), ENTRY_SPEC);
    assert.ok(result.ok);
    assert.equal(result.params.offset, 0);
});

test('offset without limit is rejected (SQLite forbids OFFSET without LIMIT)', () => {
    for (const query of ['offset=10', 'offset=0']) {
        const result = parseListParams(sp(query), ENTRY_SPEC);
        assert.equal(result.ok, false, `'${query}' must be rejected`);
        assert.ok(!result.ok);
        assert.equal(result.error, 'offset richiede limit');
    }
});

test('garbage limit is rejected with 400-worthy error', () => {
    for (const bad of ['abc', '-1', '1.5', '', ' ', '1e3', '0x10']) {
        const result = parseListParams(sp(`limit=${encodeURIComponent(bad)}`), ENTRY_SPEC);
        assert.equal(result.ok, false, `limit='${bad}' should be rejected`);
    }
});

test('limit below 1 or above maxLimit is rejected', () => {
    assert.equal(parseListParams(sp('limit=0'), ENTRY_SPEC).ok, false);
    const big = parseListParams(sp('limit=100000'), { ...ENTRY_SPEC, maxLimit: 500 });
    assert.equal(big.ok, false);
});

test('garbage offset is rejected', () => {
    for (const bad of ['abc', '-5', '2.2', '']) {
        assert.equal(parseListParams(sp(`offset=${encodeURIComponent(bad)}`), ENTRY_SPEC).ok, false);
    }
});

test('orderBy must be in the whitelist; encrypted-column sort is rejected', () => {
    const ok = parseListParams(sp('orderBy=createdAt'), ENTRY_SPEC);
    assert.ok(ok.ok);
    assert.equal(ok.params.orderBy, 'createdAt');

    // 'content' and 'title' are ENC: columns and must never be sortable.
    for (const forbidden of ['content', 'title', 'notes', 'drop table', 'id; --']) {
        assert.equal(
            parseListParams(sp(`orderBy=${encodeURIComponent(forbidden)}`), ENTRY_SPEC).ok,
            false,
            `orderBy='${forbidden}' must be rejected`,
        );
    }
});

test('orderDir accepts asc/desc case-insensitively and rejects anything else', () => {
    assert.equal(parseListParams(sp('orderDir=asc'), ENTRY_SPEC).ok && parseListParams(sp('orderDir=asc'), ENTRY_SPEC).ok, true);
    const asc = parseListParams(sp('orderDir=ASC'), ENTRY_SPEC);
    assert.ok(asc.ok);
    assert.equal(asc.params.orderDir, 'asc');
    assert.equal(parseListParams(sp('orderDir=sideways'), ENTRY_SPEC).ok, false);
    assert.equal(parseListParams(sp('orderDir='), ENTRY_SPEC).ok, false);
});

test('metadata flag is rejected unless the spec opts in', () => {
    assert.equal(parseListParams(sp('metadata=true'), ENTRY_SPEC).ok, false);

    const attachmentSpec = {
        sortableColumns: ['createdAt', 'size', 'type'] as const,
        defaultOrderBy: 'createdAt',
        allowMetadataOnly: true,
    };
    const on = parseListParams(sp('metadata=true'), attachmentSpec);
    assert.ok(on.ok);
    assert.equal(on.params.metadataOnly, true);

    const off = parseListParams(sp('metadata=false'), attachmentSpec);
    assert.ok(off.ok);
    assert.equal(off.params.metadataOnly, false);

    assert.equal(parseListParams(sp('metadata=yes'), attachmentSpec).ok, false);
});

test('lookup flag is rejected unless allowed and cannot be combined with metadata', () => {
    assert.equal(parseListParams(sp('lookup=true'), ENTRY_SPEC).ok, false);

    const patientSpec = {
        sortableColumns: ['updatedAt', 'lastName'] as const,
        defaultOrderBy: 'updatedAt',
        allowMetadataOnly: true,
        allowLookup: true,
    };
    const on = parseListParams(sp('lookup=true'), patientSpec);
    assert.ok(on.ok);
    assert.equal(on.params.lookupOnly, true);
    assert.equal(on.params.metadataOnly, false);

    const off = parseListParams(sp('lookup=false'), patientSpec);
    assert.ok(off.ok);
    assert.equal(off.params.lookupOnly, false);

    assert.equal(parseListParams(sp('lookup=yes'), patientSpec).ok, false);
    assert.equal(parseListParams(sp('metadata=true&lookup=true'), patientSpec).ok, false);
});

test('parseCappedLimit and parseDateParam treat unreadable values as no filter', () => {
    assert.equal(parseCappedLimit(null, 100), null);
    assert.equal(parseCappedLimit('0', 100), null);
    assert.equal(parseCappedLimit('abc', 100), null);
    assert.equal(parseCappedLimit('25', 100), 25);
    assert.equal(parseCappedLimit('500', 200), 200);
    assert.equal(parseDateParam(null), null);
    assert.equal(parseDateParam('non una data'), null);
    assert.equal(parseDateParam('2026-05-02')?.toISOString(), '2026-05-02T00:00:00.000Z');
});

test('encrypted columns are rejected at compile time and at runtime by definePlaintextSortColumns and parseListParams', () => {
    assert.deepEqual(ENCRYPTED_COLUMNS_BY_TABLE, encryptedFields);
    const allowed = definePlaintextSortColumns('observations', { observedAt: 'observed_at', createdAt: 'created_at' });
    assert.deepEqual(Object.keys(allowed), ['observedAt', 'createdAt']);

    assert.throws(
        () => definePlaintextSortColumns('observations', {
            // @ts-expect-error -- encrypted column must be rejected by the type system
            notes: 'notes',
        }),
        /Encrypted column "notes" on table "observations"/,
    );
    assert.throws(
        () => definePlaintextSortColumns('therapies', {
            // @ts-expect-error -- encrypted column must be rejected by the type system
            motivation: 'motivation',
        }),
        /Encrypted column "motivation" on table "therapies"/,
    );
    assert.throws(
        () => definePlaintextSortColumns('patients', {
            // @ts-expect-error -- encrypted column must be rejected by the type system
            address: 'address',
        }),
        /Encrypted column "address" on table "patients"/,
    );
    assert.throws(
        () => parseListParams(sp('orderBy=content'), {
            table: 'entries',
            sortableColumns: ['date', 'content'],
            defaultOrderBy: 'date',
        }),
        /Encrypted column "content" on table "entries"/,
    );
    assert.throws(
        () => definePlaintextSortColumns('observations', {
            // @ts-expect-error -- encrypted Drizzle column aliased under a plaintext sort key must be rejected
            createdAt: observations.notes,
        }),
        /maps to encrypted column "notes" on table "observations"/,
    );
    assert.throws(
        () => definePlaintextSortColumns('patients', {
            // @ts-expect-error -- snake_case encrypted Drizzle column aliased under a plaintext sort key must be rejected
            updatedAt: patients.deletionReason,
        }),
        /maps to encrypted column "deletion_reason" on table "patients"/,
    );
    assert.throws(
        () => definePlaintextSortColumns('observations', {
            // @ts-expect-error -- column belonging to another table must be rejected
            createdAt: therapies.createdAt,
        }),
        /maps to column "therapies\.created_at", expected table "observations"/,
    );
});
