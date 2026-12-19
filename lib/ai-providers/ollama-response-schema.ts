export type OllamaSchemaEndpoint = 'tags' | 'show' | 'ps';
export type OllamaSchemaRevision = '0.40.16' | '0.40.20';

type Owner = Readonly<Record<string, unknown>>;
type ValueCheck = Readonly<{ valid(value: unknown, owner: Owner): boolean }>;
type FieldSchema =
    | 'open'
    | 'scalar'
    | Readonly<{ fields: Readonly<Record<string, FieldSchema | ValueCheck>> }>
    | Readonly<{ items: FieldSchema }>
    | Readonly<{ oneOf: readonly string[] }>;

const object = (fields: Record<string, FieldSchema | ValueCheck>): FieldSchema => Object.freeze({ fields: Object.freeze(fields) });
const list = (items: FieldSchema): FieldSchema => Object.freeze({ items });
const scalars = (...names: string[]) => Object.fromEntries(names.map((name) => [name, 'scalar' as const]));

const MODEL_DETAILS = object({
    ...scalars('parent_model', 'format', 'family', 'parameter_size', 'quantization_level', 'context_length', 'embedding_length', 'runner'),
    families: list('scalar'),
});
const TOOL_CALL = object({
    id: 'scalar',
    function: object({ ...scalars('index', 'name'), arguments: 'open' }),
});
const CAPABILITIES = list(Object.freeze({ oneOf: Object.freeze([
    'completion', 'tools', 'insert', 'vision', 'embedding', 'thinking', 'image', 'audio', 'decision', 'speech',
]) }));

const SHOW_FIELDS = {
    ...scalars(
        'license', 'modelfile', 'parameters', 'template', 'system', 'renderer', 'parser', 'template_source',
        'remote_model', 'remote_host', 'modified_at', 'requires',
    ),
    model_info: 'open',
    projector_info: 'open',
    voices: list('scalar'),
    thinking: object({ values: list('scalar'), default: 'scalar' }),
    details: MODEL_DETAILS,
    messages: list(object({
        ...scalars('role', 'content', 'thinking', 'tool_name', 'tool_call_id'),
        images: list('scalar'),
        tool_calls: list(TOOL_CALL),
    })),
    tensors: list(object({ ...scalars('name', 'type'), shape: list('scalar') })),
    capabilities: CAPABILITIES,
    manifests: list(object(scalars('digest', 'runner', 'format', 'selected'))),
} satisfies Record<string, FieldSchema>;

export const OLLAMA_LICENSE_LAYERS_MAX = 16;
const isLicenseLayers = (value: unknown, show: Owner) => Array.isArray(value) && value.length > 0
    && value.length <= OLLAMA_LICENSE_LAYERS_MAX && value.every((layer) => typeof layer === 'string')
    && show.license === value.join('\n');
const isServingContextLength = (value: unknown, show: Owner) => {
    const info: Owner = Object(show.model_info);
    const architecture = info['general.architecture'];
    if (typeof architecture !== 'string' || !architecture.trim()) return false;
    const maximum = info[`${architecture}.context_length`];
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 4
        && typeof maximum === 'number' && Number.isSafeInteger(maximum) && value <= maximum;
};
const SHOW_0_40_20 = object({
    ...SHOW_FIELDS,
    licenses: Object.freeze({ valid: isLicenseLayers }),
    serving_context_length: Object.freeze({ valid: isServingContextLength }),
});

const OLLAMA_0_40_RESPONSE_SCHEMAS: Readonly<Record<OllamaSchemaEndpoint, FieldSchema>> = Object.freeze({
    tags: object({
        models: list(object({
            ...scalars('name', 'model', 'remote_model', 'remote_host', 'modified_at', 'size', 'digest'),
            details: MODEL_DETAILS,
            capabilities: CAPABILITIES,
        })),
    }),
    show: object(SHOW_FIELDS),
    ps: object({
        models: list(object({
            ...scalars('name', 'model', 'size', 'digest', 'expires_at', 'size_vram', 'context_length', 'runner'),
            ...scalars('remote_model', 'remote_host'),
            details: MODEL_DETAILS,
        })),
    }),
});

const FIELD_LABEL_MAX = 120;
const printable = (value: string) => value.replace(/[^\w.-]/g, '?').slice(0, 48);

function firstUnknownField(value: unknown, schema: FieldSchema, path: string): string | null {
    if (schema === 'open' || value === null) return null;
    if (schema === 'scalar') return typeof value === 'object' ? `${path}:non_scalar` : null;
    if ('oneOf' in schema) {
        if (typeof value !== 'string') return `${path}:non_string`;
        return schema.oneOf.includes(value) ? null : `${path}=${printable(value)}`;
    }
    if ('items' in schema) {
        if (!Array.isArray(value)) return `${path}:non_array`;
        for (const item of value) {
            const unknown = firstUnknownField(item, schema.items, `${path}[]`);
            if (unknown) return unknown;
        }
        return null;
    }
    if (typeof value !== 'object' || Array.isArray(value)) return `${path || '.'}:non_object`;
    for (const [key, child] of Object.entries(value)) {
        const label = printable(key) || '""';
        const childPath = path ? `${path}.${label}` : label;
        if (!Object.hasOwn(schema.fields, key)) return childPath;
        const childSchema = schema.fields[key];
        if (typeof childSchema === 'object' && 'valid' in childSchema) {
            if (!childSchema.valid(child, value as Owner)) return `${childPath}:invalid`;
            continue;
        }
        const unknown = firstUnknownField(child, childSchema, childPath);
        if (unknown) return unknown;
    }
    return null;
}

export function findUnknownOllamaField(endpoint: OllamaSchemaEndpoint, response: unknown, revision: OllamaSchemaRevision): string | null {
    const schema = revision === '0.40.20' && endpoint === 'show' ? SHOW_0_40_20 : OLLAMA_0_40_RESPONSE_SCHEMAS[endpoint];
    const field = firstUnknownField(response, schema, '');
    return field === null ? null : field.slice(0, FIELD_LABEL_MAX);
}
