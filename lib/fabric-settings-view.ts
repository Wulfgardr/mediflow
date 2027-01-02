import { z } from 'zod';
import {
    DETERMINISTIC_CAPABILITY_IDS,
    EGRESS_PROFILES,
    FABRIC_SCHEMA_VERSION,
    FABRIC_VENUES,
    GENERATIVE_CAPABILITY_IDS,
    type CapabilityClass,
    type EgressProfileId,
    type FabricAvailabilityDisposition,
    type FabricCapabilityId,
    type FabricOperation,
    type FabricReviewPolicy,
    type FabricVenue,
} from './ai-providers/fabric/contract';
import {
    VENUE_OBSERVATION_REASONS, VENUE_OBSERVATION_STATES, buildObservabilitySnapshot,
    type FabricObservabilitySnapshot,
    type VenueObservation,
    type VenueObservationReason,
    type VenueObservationState,
} from './ai-providers/fabric/routing-observability';
import type { FabricStatusSnapshot } from './ai-providers/fabric/status';
import { FABRIC_STATUS_CAPABILITIES } from './ai-providers/fabric/catalog';
import {
    LOCAL_DISCLOSURE_STATES, providerDisclosureFor,
    type ProviderDisclosureLifecycle,
    type ProviderDisclosureRow,
} from './ai-providers/fabric/provider-disclosure';

export type FabricStatusCapability = FabricStatusSnapshot['capabilities'][number];

export type FabricVenueCopy = Readonly<{
    title: string;
    description: string;
}>;

export const FABRIC_VENUE_COPY: Readonly<Record<FabricVenue, FabricVenueCopy>> = Object.freeze({
    local_process: Object.freeze({ title: 'Questo Mac', description: 'Le funzioni locali usano questo Mac. Ollama gestisce i modelli installati.' }),
    home_base: Object.freeze({ title: 'Postazione principale', description: 'La postazione principale esegue il calcolo per un dispositivo abbinato.' }),
    on_device: Object.freeze({ title: 'Sul dispositivo', description: 'Nessuna funzione del registro esegue il calcolo sul dispositivo abbinato.' }),
    cloud: Object.freeze({ title: 'Fuori dalla postazione', description: 'Il registro locale non assegna funzioni a servizi esterni.' }),
});

export const VENUE_OBSERVATION_REASON_LABELS: Readonly<Record<VenueObservationReason, string>> = Object.freeze({
    target_invalid: 'L’indirizzo del servizio locale non è valido.',
    daemon_unreachable: 'Il servizio Ollama non risponde.',
    no_local_models: 'Ollama risponde, ma non ha modelli locali installati.',
    configured_model_missing: 'Ollama risponde, ma il modello scelto non è installato.',
    mode_disabled: 'La modalità Postazione principale è disattivata.',
    egress_profile_closed: 'L’uscita dalla postazione è chiusa.',
    not_implemented: 'Questa modalità non è ancora disponibile.',
    not_probed: 'Lo stato non è stato verificato.',
});

export const VENUE_OBSERVATION_STATE_LABELS: Readonly<Record<VenueObservationState, string>> = Object.freeze({
    available: 'Disponibile',
    degraded: 'Disponibilità ridotta',
    offline: 'Non disponibile',
    unknown: 'Stato non verificato',
});

export const PROVIDER_DISCLOSURE_LIFECYCLE_LABELS: Readonly<Record<ProviderDisclosureLifecycle, string>> = Object.freeze({
    available_unqualified: 'Configurazione presente',
    degraded: 'Servizio con funzionalità ridotte',
    revoked: 'Autorizzazione revocata',
    missing: 'Configurazione assente',
    corrupt: 'Configurazione illeggibile',
    unavailable: 'Configurazione non disponibile',
    invalid: 'Configurazione non valida',
    not_applicable: 'Non applicabile',
});

export function describeProviderDisclosure(provider: ProviderDisclosureRow) {
    const { effective } = provider;
    return Object.freeze({
        declared: provider.id === 'ollama'
            ? 'Solo proposte su questo Mac. Nessun invio esterno.'
            : `Solo informativo. L’abbonamento a ${provider.id === 'openai' ? 'ChatGPT' : 'Claude'} non include l’accesso alle API.`,
        lifecycle: PROVIDER_DISCLOSURE_LIFECYCLE_LABELS[effective.lifecycle],
        executionDisposition: {
            not_observed: 'Esecuzione da verificare',
            denied_by_contract: 'Esecuzione bloccata',
            execution_disabled: 'Esecuzione disabilitata nel registro',
        }[effective.executionDisposition],
    });
}

export const FABRIC_CAPABILITY_LABELS: Readonly<Record<FabricCapabilityId, string>> = Object.freeze({
    patient_insight: 'Quadro paziente',
    smart_import: 'Importazione assistita',
    document_synthesis: 'Sintesi dei documenti',
    ocr: 'Lettura di scansioni e immagini',
    treatment_reasoning: 'Revisione del trattamento',
    dossier_step_entries: 'Voci proposte dai documenti',
    patient_summary_synthesis: 'Testo dal riepilogo con fonti',
    icd_lookup: 'Ricerca diagnosi ICD-11',
    aifa_drug_search: 'Ricerca farmaci AIFA',
    service_prescription_matching: 'Abbinamento delle prestazioni',
    evidence_absorption: 'Organizzazione delle evidenze',
    patient_open_loops: 'Attività cliniche in sospeso',
    fhir_export: 'Esportazione FHIR',
    document_classification: 'Classificazione dei documenti',
    document_identity_resolution: 'Riconoscimento dell’identità nel documento',
    pii_redaction_layer1: 'Riduzione dei dati identificativi',
    fse_document_validation: 'Controllo documenti FSE',
    observation_range_classification: 'Classificazione dei valori osservati',
});

export const FABRIC_OPERATION_LABELS: Readonly<Record<FabricOperation, string>> = Object.freeze({
    extraction: 'Estrazione',
    ocr: 'Lettura OCR',
    reasoning: 'Supporto al ragionamento',
    synthesis: 'Sintesi',
    classification: 'Classificazione',
    lookup: 'Consultazione',
    matching: 'Abbinamento',
    validation: 'Validazione',
    projection: 'Quadro informativo',
    export: 'Esportazione',
    redaction: 'Riduzione dei dati identificativi',
});

export const FABRIC_REVIEW_LABELS: Readonly<Record<FabricReviewPolicy, string>> = Object.freeze({
    review_first: 'Propone, decide il medico',
    informational: 'Solo lettura',
});

export type FabricAvailabilityCopy = Readonly<{
    title: string;
    description: string;
}>;

export const FABRIC_AVAILABILITY_COPY: Readonly<
    Record<FabricAvailabilityDisposition, FabricAvailabilityCopy>
> = Object.freeze({
    available: Object.freeze({ title: 'Disponibile nell’app', description: 'Puoi usare la funzione. Il servizio e il modello dipendono dalla configurazione.' }),
    proposal_only: Object.freeze({ title: 'Solo proposta', description: 'Rivedi la proposta prima di inserirla nella scheda.' }),
    manual_only: Object.freeze({ title: 'Solo manuale', description: 'Il registro non espone un’esecuzione automatica.' }),
    unavailable: Object.freeze({ title: 'Non disponibile', description: 'Il registro non può eseguire questa funzione.' }),
});

export const EGRESS_PROFILE_LABELS: Readonly<Record<EgressProfileId, Readonly<{
    title: string;
    description: string;
}>>> = Object.freeze({
    local_only: Object.freeze({ title: 'Solo locale', description: 'I dati restano sul Mac.' }),
    cloud_authorized_redacted: Object.freeze({ title: 'Servizio esterno · solo dati ridotti e autorizzati', description: 'Il registro non consente invii con questo profilo.' }),
});

export type FabricCapabilityAvailabilityPresentation = Readonly<{
    status: FabricAvailabilityCopy;
    venues: string;
    egress: string;
    disposition: FabricStatusCapability['availabilityDisposition'];
    terminalUnavailable: boolean;
}>;

const OPERATIONS_WITHOUT_CALLERS: ReadonlySet<FabricCapabilityId> = new Set(['dossier_step_entries', 'patient_summary_synthesis']);

export function describeFabricCapabilityAvailability(
    capability: FabricStatusCapability,
): FabricCapabilityAvailabilityPresentation {
    const disposition = OPERATIONS_WITHOUT_CALLERS.has(capability.id) ? 'unavailable' : capability.availabilityDisposition;
    const terminalUnavailable = disposition === 'unavailable';
    return Object.freeze({
        disposition,
        status: FABRIC_AVAILABILITY_COPY[disposition],
        venues: terminalUnavailable
            ? 'Nessuna sede: funzione non eseguibile'
            : capability.venues.map((venue) => FABRIC_VENUE_COPY[venue].title).join(' · '),
        egress: terminalUnavailable
            ? 'Non applicabile'
            : EGRESS_PROFILE_LABELS[capability.egressProfile.id].title,
        terminalUnavailable,
    });
}

export type FabricCapabilityGroup = Readonly<{
    id: CapabilityClass;
    title: string;
    description: string;
    capabilities: readonly FabricStatusCapability[];
}>;

const CAPABILITY_ORDER: ReadonlyMap<FabricCapabilityId, number> = new Map([
    ...GENERATIVE_CAPABILITY_IDS,
    ...DETERMINISTIC_CAPABILITY_IDS,
].map((id, index) => [id, index]));

const VENUE_ORDER: ReadonlyMap<FabricVenue, number> = new Map(
    FABRIC_VENUES.map((venue, index) => [venue, index]),
);

export function groupFabricCapabilities(
    capabilities: readonly FabricStatusCapability[],
): readonly FabricCapabilityGroup[] {
    const sorted = [...capabilities].sort((left, right) => (
        (CAPABILITY_ORDER.get(left.id) ?? Number.MAX_SAFE_INTEGER)
        - (CAPABILITY_ORDER.get(right.id) ?? Number.MAX_SAFE_INTEGER)
    ));

    return Object.freeze([
        Object.freeze({
            id: 'generative' as const,
            title: 'Funzioni generative',
            description: 'Preparano testo o proposte da sottoporre alla revisione del medico.',
            capabilities: Object.freeze(sorted.filter((item) => item.class === 'generative')),
        }),
        Object.freeze({
            id: 'deterministic' as const,
            title: 'Funzioni deterministiche',
            description: 'Applicano regole e repertori locali senza dipendere da un modello generativo.',
            capabilities: Object.freeze(sorted.filter((item) => item.class === 'deterministic')),
        }),
    ]);
}

export function orderVenueObservations(
    observations: readonly VenueObservation[],
): readonly VenueObservation[] {
    return Object.freeze([...observations].sort((left, right) => (
        (VENUE_ORDER.get(left.venue) ?? Number.MAX_SAFE_INTEGER)
        - (VENUE_ORDER.get(right.venue) ?? Number.MAX_SAFE_INTEGER)
    )));
}

export type EgressProfileSummary = Readonly<{
    id: EgressProfileId;
    capabilityCount: number;
}>;

export function summarizeEgressProfiles(
    capabilities: readonly FabricStatusCapability[],
): readonly EgressProfileSummary[] {
    return Object.freeze((Object.keys(EGRESS_PROFILES) as EgressProfileId[]).map(id => Object.freeze({
        id, capabilityCount: capabilities.filter(item => item.egressProfile.id === id).length,
    })));
}

export function venueReasonLabel(reason: VenueObservationReason | null): string {
    return reason === null ? 'Nessun limite rilevato dalla verifica corrente.' : VENUE_OBSERVATION_REASON_LABELS[reason];
}

const statusEnvelope = z.strictObject({
    schemaVersion: z.literal('mediflow.ai.fabric-status.v1'),
    contractVersion: z.literal(FABRIC_SCHEMA_VERSION),
    egressGateOpen: z.boolean(),
    readinessNote: z.literal('available_unqualified'),
    providerDisclosure: z.unknown(),
    capabilities: z.array(z.unknown()),
});

const observationsEnvelope = z.strictObject({
    schemaVersion: z.literal('mediflow.ai.fabric-observability.v1'),
    fallback: z.literal('denied_by_contract'),
    observations: z.array(z.unknown()),
});

const venueRows = z.array(z.strictObject({
    venue: z.enum(FABRIC_VENUES), state: z.enum(VENUE_OBSERVATION_STATES), reason: z.enum(VENUE_OBSERVATION_REASONS).nullable(),
})).length(FABRIC_VENUES.length);

function matchesRecord(actual: unknown, expected: unknown): boolean {
    if (actual === expected) return true;
    if (!actual || !expected || typeof actual !== 'object' || typeof expected !== 'object' || Array.isArray(actual) !== Array.isArray(expected)) return false;
    const keys = Reflect.ownKeys(expected);
    return Reflect.ownKeys(actual).length === keys.length && keys.every(key => {
        const field = Object.getOwnPropertyDescriptor(actual, key);
        return field && 'value' in field && matchesRecord(field.value, Reflect.get(expected, key));
    });
}

const disclosures = LOCAL_DISCLOSURE_STATES.map(providerDisclosureFor);
const catalog = new Map<string, FabricStatusCapability>(FABRIC_STATUS_CAPABILITIES.map(entry => [entry.id, entry]));

export function parseFabricSnapshotPair(status: unknown, observability: unknown): Readonly<{
    status: FabricStatusSnapshot; observability: FabricObservabilitySnapshot;
}> {
    const header = statusEnvelope.safeParse(status);
    const routing = observationsEnvelope.safeParse(observability);
    if (!header.success || !routing.success) throw new Error('Snapshot Fabric non conforme al contratto atteso.');
    const providerDisclosure = disclosures.find(row => matchesRecord(header.data.providerDisclosure, row));
    if (!providerDisclosure) throw new Error('Disclosure provider Fabric non conforme.');
    const capabilities = header.data.capabilities.map(value => {
        const entry = value && typeof value === 'object' && 'id' in value && typeof value.id === 'string' ? catalog.get(value.id) : undefined;
        if (!entry || !matchesRecord(value, entry)) throw new Error('Registro delle funzioni Fabric non conforme.');
        return entry;
    });
    if (capabilities.length !== catalog.size || new Set(capabilities).size !== catalog.size) throw new Error('Registro delle funzioni Fabric incompleto o duplicato.');
    try {
        return Object.freeze({
            status: Object.freeze({ ...header.data, capabilities: Object.freeze(capabilities), providerDisclosure }),
            observability: buildObservabilitySnapshot(venueRows.parse(routing.data.observations)),
        });
    } catch (cause) { throw new Error('Osservazioni Fabric non conformi.', { cause }); }
}
