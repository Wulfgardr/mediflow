import { z } from 'zod';
import { isRecord } from './is-record';

export type ClosedObjectResult<Data, FieldError extends string> =
    | Readonly<{ ok: true; data: Data }>
    | Readonly<{ ok: false; error: 'not_object' | 'unexpected_fields' | FieldError }>;

export function closedObjectParser<Shape extends z.ZodRawShape, const FieldErrors extends Readonly<Record<keyof Shape & string, string>>>(
    shape: Shape,
    fieldErrors: FieldErrors,
) {
    const keys = z.strictObject(Object.fromEntries(Object.keys(shape).map(key => [key, z.unknown()])));
    const fields = z.object(shape);
    return (value: unknown): ClosedObjectResult<z.output<typeof fields>, FieldErrors[keyof FieldErrors]> => {
        if (!isRecord(value)) return { ok: false, error: 'not_object' };
        if (!keys.safeParse(value).success) return { ok: false, error: 'unexpected_fields' };
        const parsed = fields.safeParse(value);
        if (parsed.success) return { ok: true, data: parsed.data };
        const failed = new Set(parsed.error.issues.map(issue => issue.path[0]));
        for (const key in fieldErrors) if (failed.has(key)) return { ok: false, error: fieldErrors[key] };
        return { ok: false, error: 'unexpected_fields' };
    };
}

export function parseJsonContent(content: unknown): Readonly<{ ok: true; value: unknown }> | Readonly<{ ok: false; error: 'not_json'; cause: unknown }> {
    if (typeof content !== 'string') return { ok: true, value: content };
    try { return { ok: true, value: JSON.parse(content) }; } catch (cause) { return { ok: false, error: 'not_json', cause }; }
}
