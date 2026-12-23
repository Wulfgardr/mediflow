import type { z } from 'zod';
import { browserPolicy, ordinaryWireObject } from '../chatgpt-product/ordinary-wire';

export type BrowserOrdinarySettings = Readonly<Omit<z.output<typeof browserPolicy>, 'schema'>>;
export function parseOrdinaryBrowserSettings(v: unknown): BrowserOrdinarySettings {
    const x = ordinaryWireObject(v, ['schema', 'revision', 'enabled', 'retention', 'preferences', 'lanes']);
    const parsed = browserPolicy.safeParse(x);
    if (!parsed.success) throw Object.assign(new Error('Operazione OpenAI non disponibile.'), { code: 'upstream_error' });
    const { revision, enabled, retention, preferences, lanes } = parsed.data;
    return Object.freeze({ revision, enabled, retention, preferences, lanes });
}

const boundaryChecks: Readonly<Record<string, string>> = Object.freeze({
    nproc: 'avvio di altri processi', fork: 'avvio di altri processi', spawn: 'avvio di altri processi',
    thread: 'funzionamento minimo del processo', descriptors: 'canali ereditati dal sistema',
    owned_read: 'cartella di lavoro dedicata', owned_write: 'cartella di lavoro dedicata',
    protected_write: 'protezione della configurazione', protected_rename: 'protezione della configurazione',
    outside_read: 'lettura fuori dalla cartella dedicata', outside_write: 'scrittura fuori dalla cartella dedicata',
    home_read: 'lettura della cartella personale', data_read: 'lettura dell’archivio MediFlow', database_read: 'lettura dell’archivio MediFlow',
    proxy_connect: 'collegamento al servizio ufficiale', loopback_other: 'servizi locali', unix_socket: 'servizi locali',
    mach_lookup: 'servizi di sistema', external_network: 'rete fuori dalle destinazioni ufficiali',
});
export function publicCaPreparationReason(value: unknown): 'public_ca_mismatch' | null {
    const boundary = value && typeof value === 'object' ? (value as Record<string, unknown>).boundary : null;
    return boundary && typeof boundary === 'object' && (boundary as Record<string, unknown>).reason === 'public_ca_mismatch'
        ? 'public_ca_mismatch' : null;
}
const NOTHING_SENT = 'Nessun dato è stato inviato a ChatGPT.';
/** Honest refusal on the Mac: what is missing, and that nothing left the station. */
export function boundaryPreparationError(value: unknown): string {
    const boundary = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>).boundary : null;
    const notice = boundary && typeof boundary === 'object' && !Array.isArray(boundary) ? boundary as Record<string, unknown> : null;
    if (publicCaPreparationReason(value)) return `Le autorità di certificazione non corrispondono al fascio verificato. ${NOTHING_SENT}`;
    const build = typeof notice?.osBuild === 'string' && /^[0-9]{2}[A-Z][0-9]{1,5}[a-z]?$/u.test(notice.osBuild) ? ` ${notice.osBuild}` : '';
    const failed = Array.isArray(notice?.failed) ? [...new Set(notice.failed.filter((name): name is string => typeof name === 'string' && Object.hasOwn(boundaryChecks, name)).map(name => boundaryChecks[name]))] : [];
    if (notice?.stage === 'probe' && notice.probe === 'failed' && failed.length)
        return `Il contenitore di sicurezza non supera il controllo su macOS${build}: ${failed.join(', ')}. ${NOTHING_SENT}`;
    if (notice?.stage === 'probe') return `Il controllo del contenitore di sicurezza non si è concluso su macOS${build}. ${NOTHING_SENT}`;
    if (notice?.stage === 'sources') return `Il programma ChatGPT o il profilo di sistema non corrispondono alle versioni verificate. ${NOTHING_SENT}`;
    if (notice?.stage === 'build') return `Il custode di sicurezza non si compila: servono gli strumenti da riga di comando di Xcode. ${NOTHING_SENT}`;
    return `Questa postazione non ha superato le verifiche di sicurezza per ChatGPT. ${NOTHING_SENT}`;
}
