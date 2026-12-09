import { createHash } from 'node:crypto';
import encryptedFields from './backup-encrypted-fields.json';
import { dbServer } from './db-server';
import { isEncryptedFieldValue } from './locked-field-guard';
import { rejectLockedFieldWrite } from './locked-field-write-admission';
import { READ_PROOF_HEADER } from './read-proof-ledger';

const REFUSALS = {
    outdated: { code: 'READ_PROOF_CLIENT_OUTDATED', error: 'Aggiorna MediFlow su questo dispositivo per salvare le modifiche.' },
    unread: { code: 'READ_PROOF_MISMATCH', error: 'Un campo cifrato è cambiato o non è stato letto in questa sessione: ricarica e riprova. Nessuna modifica.' },
};

export function rejectUnreadFieldWrite(table: keyof typeof encryptedFields, values: Readonly<Record<string, unknown>>, request: Request | undefined, id: string) {
    const fields = encryptedFields[table].filter(name => values[name] !== undefined);
    const stored = dbServer.$client.prepare<[string], Record<string, unknown>>(`SELECT id${fields.map(name => `, ${name.replace(/[A-Z]/gu, c => '_' + c.toLowerCase())} AS "${name}"`).join('')} FROM "${table}" WHERE id = ?`)
        .get(id);
    const proofs = request?.headers.get(READ_PROOF_HEADER);
    const field = fields.find(name => isEncryptedFieldValue(stored?.[name]) && values[name] !== stored[name]
        && !proofs?.split(' ').includes(createHash('sha256').update(stored[name]).digest('hex')));
    return rejectLockedFieldWrite(table, values) ?? (field === undefined ? null
        : { status: 409 as const, value: { ...REFUSALS[typeof proofs === 'string' ? 'unread' : 'outdated'], field } });
}
