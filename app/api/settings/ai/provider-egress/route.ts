import { NextResponse } from 'next/server';
import { apiFailure } from '@/lib/api-error-response';
import { providerCredentialConfigured } from '@/lib/ai-provider-egress/provider-egress-host';
import {
    auditProviderEgress, guardProviderEgressMutation, noStore, PROVIDER_EGRESS_FAILURE,
} from '@/lib/ai-provider-egress/provider-egress-http';
import {
    isProviderEgressFunction, isProviderEgressProvider, PROVIDER_EGRESS_FUNCTIONS, PROVIDER_EGRESS_PROVIDERS, providerEgressChangeFlags,
    ProviderEgressSettingsError, type ProviderEgressSettings, type ProviderEgressSettingsChange,
} from '@/lib/ai-provider-egress/provider-egress-settings';
import { readProviderEgressSettings, writeProviderEgressSettings } from '@/lib/ai-provider-egress/provider-egress-settings-store';
import { qualifiedOperationModel } from '@/lib/ai-providers/v2/provider-qualified-models';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function view(settings: ProviderEgressSettings) {
    return {
        schemaVersion: 'mediflow.provider-egress-status.v2',
        revision: settings.revision,
        origin: settings.origin,
        controllerDeclaration: settings.controllerDeclaration,
        pending: settings.pending ? {
            revision: settings.pending.revision,
            controllerDeclaration: settings.pending.controllerDeclaration,
            providers: PROVIDER_EGRESS_PROVIDERS.filter((provider) => PROVIDER_EGRESS_FUNCTIONS.some((functionId) => settings.pending?.functions[functionId][provider])),
        } : null,
        functions: PROVIDER_EGRESS_FUNCTIONS.map((functionId) => ({
            functionId,
            documents: 'synthetic_only',
            providers: PROVIDER_EGRESS_PROVIDERS.map((provider) => {
                const qualified = qualifiedOperationModel(provider, functionId);
                return {
                    provider,
                    enabled: settings.functions[functionId][provider],
                    model: qualified?.model ?? null,
                    patientDocuments: qualified?.dataUses.includes('redacted_clinical') ?? false,
                    credentialConfigured: providerCredentialConfigured(provider),
                };
            }),
        })),
    };
}

export async function GET(): Promise<NextResponse> {
    if (!await requireSession()) return unauthorizedResponse();
    try { return noStore(view(await readProviderEgressSettings())); }
    catch { return apiFailure('settings_unavailable', PROVIDER_EGRESS_FAILURE, 503); }
}

const TEXT = (value: unknown) => typeof value === 'string' ? value.trim() : '';

function change(body: Record<string, unknown>): ProviderEgressSettingsChange | null {
    if (body.kind === 'function' && isProviderEgressFunction(body.functionId) && isProviderEgressProvider(body.provider) && typeof body.enabled === 'boolean') {
        return { kind: 'function', functionId: body.functionId, provider: body.provider, enabled: body.enabled };
    }
    if (body.kind === 'declare') {
        return { kind: 'declare', legalBasis: TEXT(body.legalBasis), processorAgreement: TEXT(body.processorAgreement),
            retention: TEXT(body.retention), declaredAt: new Date().toISOString() };
    }
    if (body.kind === 'withdraw_declaration') return { kind: 'withdraw_declaration' };
    if (body.kind === 'reconfirm' && typeof body.revision === 'string') return { kind: 'reconfirm', revision: body.revision };
    return null;
}

export async function PUT(request: Request): Promise<NextResponse> {
    const guarded = await guardProviderEgressMutation(request);
    if (guarded instanceof NextResponse) return guarded;
    const { session, body } = guarded;
    const requested = change(body);
    if (!requested || typeof body.expectedRevision !== 'string') return apiFailure('input_invalid', PROVIDER_EGRESS_FAILURE, 400);
    try {
        return noStore(view(await writeProviderEgressSettings(body.expectedRevision, requested, { request, session })));
    } catch (error) {
        const code = error instanceof ProviderEgressSettingsError ? error.code : 'settings_unavailable';
        await auditProviderEgress(request, session, 'denied', code, providerEgressChangeFlags(requested), 'ai.provider_egress.settings_changed');
        return apiFailure(code, code === 'revision_conflict' ? 'Le impostazioni sono cambiate: rileggi e riprova.'
            : code === 'settings_invalid' ? 'Ogni voce della dichiarazione deve avere da 3 a 240 caratteri.' : PROVIDER_EGRESS_FAILURE,
        code === 'revision_conflict' ? 409 : code === 'settings_invalid' ? 400 : 503);
    }
}
