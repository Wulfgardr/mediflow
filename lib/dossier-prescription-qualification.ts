import 'server-only';

import { createHash } from 'node:crypto';
import { DOSSIER_PRESCRIPTION_PUBLIC_PROFILE_ID, type DossierPrescriptionProfile } from './domain/documents/dossier-prescription';

export const DOSSIER_PRESCRIPTION_PUBLIC_QUALIFICATION: Readonly<Record<string, { qualified: boolean }>> = Object.freeze({
    [DOSSIER_PRESCRIPTION_PUBLIC_PROFILE_ID]: { qualified: false },
});
const QUALIFICATION = /^([a-z0-9][a-z0-9._-]{0,62}:v[1-9][0-9]{0,3})@([a-f0-9]{64})$/u;

export function dossierPrescriptionProfileSha256(profile: DossierPrescriptionProfile): string {
    const canonical = JSON.stringify(profile, (_, value: unknown) =>
        value !== null && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
            : value);
    return createHash('sha256').update(canonical).digest('hex');
}

function qualifiedDigests(config: string | undefined) {
    const digests = new Map<string, string>();
    if (!config?.trim() || config.length > 16 * 1024) return digests;
    for (const token of config.split(',')) {
        const match = QUALIFICATION.exec(token.trim());
        if (!match || digests.has(match[1])) return new Map<string, string>();
        digests.set(match[1], match[2]);
    }
    return digests;
}

export function localDossierPrescriptionQualification(profiles?: readonly DossierPrescriptionProfile[] | 'invalid',
    config = process.env.MEDIFLOW_DOSSIER_QUALIFIED_PRESCRIPTION_PROFILES) {
    const digests = qualifiedDigests(config);
    const localProfiles = new Map(profiles === 'invalid' ? [] : profiles?.map(profile => [profile.id, dossierPrescriptionProfileSha256(profile)]));
    return (id: string) => {
        const published = Object.hasOwn(DOSSIER_PRESCRIPTION_PUBLIC_QUALIFICATION, id) ? DOSSIER_PRESCRIPTION_PUBLIC_QUALIFICATION[id] : undefined;
        if (published) return { qualified: published.qualified };
        const sha256 = localProfiles.get(id);
        return { sha256, qualified: sha256 !== undefined && digests.get(id) === sha256 };
    };
}
