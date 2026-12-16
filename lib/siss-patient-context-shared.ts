import { inferIdentifierType, type PatientIdentifierType } from './patient-identity';
import { SISS_ACTIONS, type SissAction } from './siss-actions';
import { getSissActionDescriptor } from './siss-catalog';

export const SISS_PATIENT_CONTEXT_ACTIONS = SISS_ACTIONS;
export type SissPatientContextAction = SissAction;

export type SissPatientContextTransportMode = 'portal-handoff' | 'certified-api';

export type SissPatientContextHandoffResult = {
    status: 'handoff';
    action: SissPatientContextAction;
    title: string;
    mode: SissPatientContextTransportMode;
    handoffUrl: string;
    clipboardText: string | null;
    correlationId: string;
    message: string;
};

export type SissPatientContextActionState = {
    action: SissPatientContextAction;
    requiresFiscalCode: boolean;
    available: boolean;
    reason: string | null;
};

export type SissPatientContextSummary = {
    transportMode: 'portal-handoff';
    browserSessionRequired: true;
    certifiedApiAvailable: false;
    patientFiscalCodeReady: boolean;
    actionStates: SissPatientContextActionState[];
};

function isPatientContextAction(value: string): value is SissPatientContextAction {
    return SISS_PATIENT_CONTEXT_ACTIONS.some((item) => item === value);
}

export function resolveSissPatientContextAction(value: unknown): SissPatientContextAction | null {
    return typeof value === 'string' && isPatientContextAction(value) ? value : null;
}

export function isSissPatientContextHandoffResult(value: unknown): value is SissPatientContextHandoffResult {
    return typeof value === 'object' && value !== null
        && 'status' in value && value.status === 'handoff'
        && 'action' in value && resolveSissPatientContextAction(value.action) !== null
        && 'title' in value && typeof value.title === 'string'
        && 'mode' in value && (value.mode === 'portal-handoff' || value.mode === 'certified-api')
        && 'handoffUrl' in value && typeof value.handoffUrl === 'string'
        && 'clipboardText' in value && (value.clipboardText === null || typeof value.clipboardText === 'string')
        && 'correlationId' in value && typeof value.correlationId === 'string'
        && 'message' in value && typeof value.message === 'string';
}

export function requiresSissPatientFiscalCode(action: SissPatientContextAction): boolean {
    return getSissActionDescriptor(action).requiresFiscalCode;
}

export function normalizeSissPatientTaxCode(value: string | null | undefined, type: PatientIdentifierType = inferIdentifierType(value)): string | null {
    if (!['cf', 'stp', 'eni'].includes(type)) return null;
    const normalized = value?.trim().toUpperCase() ?? '';
    if (!/^[A-Z0-9]{11,16}$/.test(normalized)) {
        return null;
    }

    return normalized;
}

export function buildSissPatientContextSummary(input: {
    patientTaxCode: string | null | undefined;
    identifierType?: PatientIdentifierType;
}): SissPatientContextSummary {
    const patientFiscalCodeReady = normalizeSissPatientTaxCode(input.patientTaxCode, input.identifierType) !== null;

    return {
        transportMode: 'portal-handoff',
        browserSessionRequired: true,
        certifiedApiAvailable: false,
        patientFiscalCodeReady,
        actionStates: SISS_PATIENT_CONTEXT_ACTIONS.map((action) => {
            const actionNeedsFiscalCode = requiresSissPatientFiscalCode(action);
            return {
                action,
                requiresFiscalCode: actionNeedsFiscalCode,
                available: actionNeedsFiscalCode ? patientFiscalCodeReady : true,
                reason: actionNeedsFiscalCode && !patientFiscalCodeReady
                    ? 'Richiede un codice fiscale valido nel profilo paziente.'
                    : null,
            };
        }),
    };
}
