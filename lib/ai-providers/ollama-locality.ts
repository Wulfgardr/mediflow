import { normalizeOllamaBaseUrl } from './base-url';
import { findUnknownOllamaField, type OllamaSchemaEndpoint, type OllamaSchemaRevision } from './ollama-response-schema';

export type OllamaLocalityFailure =
    | 'endpoint_not_loopback'
    | 'model_cloud_reference'
    | 'model_not_local'
    | 'model_pull_disabled'
    | 'provider_field_unknown'
    | 'provider_unready'
    | 'provider_version_unsupported'
    | 'response_not_local';

export const OLLAMA_LOCAL_KEEP_ALIVE = '30m';
export const OLLAMA_METADATA_TIMEOUT_MS = 5_000;
/** Budget di caricamento a freddo dell'host web: 60 s (ADR 0136, WUL-840). */
export const OLLAMA_PRELOAD_TIMEOUT_MS = 60_000;
export const OLLAMA_LOCAL_MODEL_REFERENCE_MAX_UTF8_BYTES = 674;
const STABLE_OLLAMA_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?![\s\S])/;
const HISTORICAL_OLLAMA_RELEASES = new Set(['0.33.3', '0.34.2', '0.40.4', '0.40.5', '0.40.6']);
export const SUPPORTED_OLLAMA_LOCALITY_VERSIONS = '0.32.x, 0.33.3, 0.34.2, 0.40.4, 0.40.5, 0.40.6, versioni stabili dalla 0.40.16';
export type OllamaVersionMismatch = Readonly<{ serverVersion: string; supportedVersions: string }>;
export type OllamaUnknownField = Readonly<{ serverVersion: string; endpoint: OllamaSchemaEndpoint; field: string }>;
type OllamaLocalityRule = 'observed_version' | OllamaSchemaRevision;

export function ollamaLocalityRule(serverVersion: string): OllamaLocalityRule | null {
    const match = STABLE_OLLAMA_VERSION.exec(serverVersion);
    if (!match) return null;
    const [, major, minor, patch] = match;
    if (major !== '0' || Number(minor) > 40 || (minor === '40' && Number(patch) >= 16)) {
        return /^0\.40\.1\d$/.test(serverVersion) ? '0.40.16' : '0.40.20';
    }
    if (minor === '32' || HISTORICAL_OLLAMA_RELEASES.has(serverVersion)) return 'observed_version';
    return null;
}

export class OllamaLocalityError extends Error {
    constructor(
        public readonly code: OllamaLocalityFailure,
        public readonly versionMismatch?: OllamaVersionMismatch,
        public readonly unknownField?: OllamaUnknownField,
    ) {
        super(`Ollama locality check failed: ${code}`);
        this.name = 'OllamaLocalityError';
    }
}

interface OllamaModelDescriptor {
    name?: unknown;
    model?: unknown;
    size?: unknown;
    digest?: unknown;
    remote_host?: unknown;
    remote_model?: unknown;
}

export interface OllamaLocalAttestation {
    authorityPlane: 'clinical_application';
    provider: 'ollama';
    executionMode: 'local';
    endpointClass: 'loopback';
    requestedModel: string;
    canonicalModel: string;
    digest: string;
    serverVersion: string;
    checkedAt: string;
}

function hasRemoteMarker(value: OllamaModelDescriptor): boolean {
    const isPresent = (field: unknown) => field !== undefined && field !== null && field !== '';
    return isPresent(value.remote_host) || isPresent(value.remote_model);
}

function modelName(value: OllamaModelDescriptor): string {
    return typeof value.model === 'string'
        ? value.model
        : typeof value.name === 'string' ? value.name : '';
}

function sameModel(left: string, right: string): boolean {
    const normalize = (value: string) => value.endsWith(':latest') ? value.slice(0, -7) : value;
    return normalize(left) === normalize(right);
}

export function assertLocalOllamaModelReference(model: unknown): asserts model is string {
    if (typeof model !== 'string') {
        throw new OllamaLocalityError('model_not_local');
    }
    const trimmed = model.trim();
    const normalized = trimmed.toLowerCase();
    if (
        normalized.includes('://')
        || normalized.startsWith('ollama.com/')
        || normalized.endsWith(':cloud')
        || normalized.endsWith('-cloud')
    ) {
        throw new OllamaLocalityError('model_cloud_reference');
    }
    if (!trimmed || new TextEncoder().encode(trimmed).byteLength > OLLAMA_LOCAL_MODEL_REFERENCE_MAX_UTF8_BYTES) {
        throw new OllamaLocalityError('model_not_local');
    }
}

export function strictOllamaLoopbackBaseUrl(rawBaseUrl: string): string {
    let parsed: URL;
    try {
        parsed = new URL(normalizeOllamaBaseUrl(rawBaseUrl));
    } catch {
        throw new OllamaLocalityError('endpoint_not_loopback');
    }
    if (
        parsed.protocol !== 'http:'
        || !['127.0.0.1', 'localhost'].includes(parsed.hostname)
        || parsed.username
        || parsed.password
    ) {
        throw new OllamaLocalityError('endpoint_not_loopback');
    }
    const pathname = parsed.pathname.replace(/\/$/, '');
    if (pathname && !/^\/api\/(chat|generate|tags|show|pull)$/.test(pathname)) {
        throw new OllamaLocalityError('endpoint_not_loopback');
    }
    parsed.hostname = '127.0.0.1';
    parsed.pathname = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/$/, '');
}

export function isLocalOllamaModelDescriptor(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const descriptor = value as OllamaModelDescriptor;
    return modelName(descriptor).length > 0
        && typeof descriptor.size === 'number'
        && descriptor.size > 0
        && typeof descriptor.digest === 'string'
        && descriptor.digest.length > 0
        && !hasRemoteMarker(descriptor);
}

async function fetchJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
    const response = await fetch(url, { ...init, redirect: 'error' });
    if (!response.ok) throw new OllamaLocalityError('provider_unready');
    try {
        const data: unknown = await response.json();
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new OllamaLocalityError('provider_unready');
        return data as Record<string, unknown>;
    } catch { throw new OllamaLocalityError('provider_unready'); }
}

async function fetchMetadataJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
    const timeout = AbortSignal.timeout(OLLAMA_METADATA_TIMEOUT_MS);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return fetchJson(url, { ...init, signal });
}

export async function attestLocalOllamaModel(
    rawBaseUrl: string,
    requestedModel: string,
    signal?: AbortSignal,
    numCtx?: number,
): Promise<OllamaLocalAttestation> {
    assertLocalOllamaModelReference(requestedModel);
    const baseUrl = strictOllamaLoopbackBaseUrl(rawBaseUrl);
    const versionData = await fetchMetadataJson(`${baseUrl}/api/version`, { signal });
    const serverVersion = typeof versionData.version === 'string' ? versionData.version : '';
    if (!serverVersion) throw new OllamaLocalityError('provider_unready');
    const rule = ollamaLocalityRule(serverVersion);
    if (!rule) {
        throw new OllamaLocalityError('provider_version_unsupported', {
            serverVersion: serverVersion.slice(0, 64), supportedVersions: SUPPORTED_OLLAMA_LOCALITY_VERSIONS,
        });
    }
    const knownFieldsOnly = (endpoint: OllamaSchemaEndpoint, data: Record<string, unknown>) => {
        if (rule === 'observed_version') return data;
        const field = findUnknownOllamaField(endpoint, data, rule);
        if (field !== null) throw new OllamaLocalityError('provider_field_unknown', undefined, { serverVersion, endpoint, field });
        return data;
    };

    const tagsData = knownFieldsOnly('tags', await fetchMetadataJson(`${baseUrl}/api/tags`, { signal }));
    const models = Array.isArray(tagsData.models) ? tagsData.models : [];
    const localModel = models.find((item) => {
        if (!isLocalOllamaModelDescriptor(item)) return false;
        return sameModel(modelName(item as OllamaModelDescriptor), requestedModel);
    }) as OllamaModelDescriptor | undefined;
    if (!localModel) throw new OllamaLocalityError('model_not_local');

    const canonicalModel = modelName(localModel);
    const showData = knownFieldsOnly('show', await fetchMetadataJson(`${baseUrl}/api/show`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: canonicalModel }),
        signal,
    }));
    if (hasRemoteMarker(showData) || !showData.details || typeof showData.details !== 'object') {
        throw new OllamaLocalityError('model_not_local');
    }

    if (rule !== 'observed_version' && Object.hasOwn(showData, 'manifests')) {
        const selected = Array.isArray(showData.manifests)
            ? showData.manifests.filter((entry) => entry?.selected === true)
            : [];
        if (selected.length !== 1 || typeof selected[0].digest !== 'string'
            || selected[0].digest.replace(/^sha256:/, '') !== localModel.digest) {
            throw new OllamaLocalityError('model_not_local');
        }
    }

    const preloadTimeout = AbortSignal.timeout(OLLAMA_PRELOAD_TIMEOUT_MS);
    const preloadSignal = signal ? AbortSignal.any([signal, preloadTimeout]) : preloadTimeout;
    const preloadData = await fetchJson(`${baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model: canonicalModel,
            keep_alive: OLLAMA_LOCAL_KEEP_ALIVE,
            options: numCtx === 16_384 || numCtx === 32_768 ? { num_ctx: numCtx } : undefined,
        }),
        signal: preloadSignal,
    });
    if (hasRemoteMarker(preloadData) || !sameModel(modelName(preloadData), canonicalModel)) {
        throw new OllamaLocalityError('model_not_local');
    }

    const runningData = knownFieldsOnly('ps', await fetchMetadataJson(`${baseUrl}/api/ps`, { signal }));
    const runningModels = Array.isArray(runningData.models) ? runningData.models : [];
    const loadedModel = runningModels.find((item) => {
        if (!isLocalOllamaModelDescriptor(item)) return false;
        const descriptor = item as OllamaModelDescriptor;
        return sameModel(modelName(descriptor), canonicalModel)
            && descriptor.digest === localModel.digest;
    });
    if (!loadedModel) throw new OllamaLocalityError('model_not_local');

    return {
        authorityPlane: 'clinical_application',
        provider: 'ollama',
        executionMode: 'local',
        endpointClass: 'loopback',
        requestedModel,
        canonicalModel,
        digest: localModel.digest as string,
        serverVersion,
        checkedAt: new Date().toISOString(),
    };
}

export function assertLocalOllamaResponse(
    value: unknown,
    attestation: OllamaLocalAttestation,
): void {
    if (!value || typeof value !== 'object') {
        throw new OllamaLocalityError('response_not_local');
    }
    const response = value as OllamaModelDescriptor;
    if (hasRemoteMarker(response) || !sameModel(modelName(response), attestation.canonicalModel)) {
        throw new OllamaLocalityError('response_not_local');
    }
}
