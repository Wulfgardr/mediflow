import 'server-only';

import type { DossierOriginEvidence } from './dossier-admission';

export function qualifiedDossierOrigin(sourceSha256: string, configured = process.env.MEDIFLOW_DOSSIER_INTERNAL_ORIGINS): DossierOriginEvidence | undefined {
    if (!configured?.trim()) return undefined;
    const entries = new Map<string, DossierOriginEvidence['lifecycle']>();
    for (const entry of configured.split(',')) {
        const [sha256, lifecycle, ...extra] = entry.trim().split(':');
        if (!/^[a-f0-9]{64}$/u.test(sha256) || extra.length || (lifecycle !== 'draft' && lifecycle !== 'final') || entries.has(sha256)) {
            throw new Error('Dossier origin configuration is invalid.');
        }
        entries.set(sha256, lifecycle);
    }
    const lifecycle = entries.get(sourceSha256);
    return lifecycle ? { sourceSha256, origin: 'internal', lifecycle } : undefined;
}
