import type { z } from 'zod';
import { browserPolicy, ordinaryWireObject } from '../chatgpt-product/ordinary-wire';

export type BrowserOrdinarySettings = Readonly<Omit<z.output<typeof browserPolicy>, 'schema'>>;
export function parseOrdinaryBrowserSettings(v: unknown): BrowserOrdinarySettings {
    const x = ordinaryWireObject(v, ['schema', 'revision', 'enabled', 'retention', 'preferences', 'lanes']);
    const parsed = browserPolicy.safeParse(x);
    if (!parsed.success) throw Object.assign(new Error('Operazione OpenAI non disponibile.'), { code: 'upstream_error' });
    const { revision, enabled, retention, preferences, lanes } = parsed.data;
    return Object.freeze({ revision, enabled, retention, preferences, lanes });
}
