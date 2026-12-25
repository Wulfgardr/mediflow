import 'server-only';

import { NextResponse } from 'next/server';

export const APPLICATION_LOCK_RECEIPT_SCHEMA_VERSION = 'mediflow.application-lock-receipt.v1' as const;

export type ApplicationLockReceipt = Readonly<{
    schemaVersion: typeof APPLICATION_LOCK_RECEIPT_SCHEMA_VERSION;
    state: 'server_invalidation_confirmed' | 'server_invalidation_unconfirmed';
}>;

export function applicationLockHttpStatus(receipt: ApplicationLockReceipt): 200 | 409 {
    return receipt.state === 'server_invalidation_confirmed' ? 200 : 409;
}

export function createApplicationLockResponse(receipt: ApplicationLockReceipt): NextResponse {
    return NextResponse.json(receipt, { status: applicationLockHttpStatus(receipt) });
}
