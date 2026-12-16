export function copyPreviewFields(value: unknown, keys: readonly string[], prototypes: readonly (object | null)[]): Record<string, unknown> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !prototypes.includes(Object.getPrototypeOf(value))) return null;
    const own = Reflect.ownKeys(value);
    if (own.length !== keys.length || own.some((key) => typeof key !== 'string' || !keys.includes(key))) return null;
    const output: Record<string, unknown> = {};
    for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor?.enumerable || !('value' in descriptor)) return null;
        output[key] = descriptor.value;
    }
    return output;
}

export function previewTimestamp(value: unknown): string | null {
    return typeof value === 'string' && value.length <= 32 && Number.isFinite(Date.parse(value))
        && new Date(value).toISOString() === value ? value : null;
}
