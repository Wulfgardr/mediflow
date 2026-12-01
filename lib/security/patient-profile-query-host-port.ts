import 'server-only';

import type { ProfileProjection, ProfileQuery, ProfileResult } from '../../packages/patient-profile-contracts/src/query';
import { acquireScopedPatientProfileHostPort, isCurrentScopedPatientProfileResult, publishScopedPatientProfileAliases } from '../patient-profile-service';
import type { ProfileRelease } from '../patient-profile-pseudonymization';
import { HEADLESS_AGENT_KIND_ENV } from './headless-agent-kind.ts';
import type { ServerSessionSelectionDisposal } from './server-session-projection-owner';

export type PatientProfileQueryHostPort = Readonly<{
    executeProfileQuery(input: ProfileQuery, signal?: AbortSignal): Promise<ProfileResult>;
    dispose(ending?: ServerSessionSelectionDisposal): boolean;
}>;

export function acquirePatientProfileQueryHostPort(projection: ProfileProjection, expiresAt: number,
    release: ProfileRelease, aliasTicket?: string): Promise<PatientProfileQueryHostPort | null> {
    return acquireScopedPatientProfileHostPort(projection, expiresAt, release, aliasTicket);
}

export function headlessProfileRelease(environment: Readonly<Record<string, string | undefined>>): ProfileRelease {
    return environment[HEADLESS_AGENT_KIND_ENV] === 'mini' ? 'identified' : 'pseudonymized';
}

export const isCurrentPatientProfileQueryResult = isCurrentScopedPatientProfileResult;

export const publishPatientProfileQueryAliases = publishScopedPatientProfileAliases;
