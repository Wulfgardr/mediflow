import { NextResponse } from 'next/server';
import { firstUnsealedField, unsealedFieldRefusal } from '../../unsealed-field';

type Table = 'patients' | 'entries' | 'therapies' | 'observations' | 'checkups';

export function rejectUnsealedV1Write(table: Table, values: Record<string, unknown>) {
    const field = firstUnsealedField(table, values);
    if (!field) return null;
    const refusal = unsealedFieldRefusal(field);
    return NextResponse.json(refusal.value, { status: refusal.status });
}
