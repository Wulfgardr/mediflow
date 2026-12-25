import type { SynthesisRequest } from '../chatgpt-execution/execution-contract';
import { ProductError, type ProductSnapshot } from './product-contract';
/** Read model/effort only from the exact execution-process catalog. Not admission. */
export function selectProductOption(snapshot: ProductSnapshot, optionId: string): SynthesisRequest {
    if (snapshot.state !== 'ready' || snapshot.qualification.state !== 'qualified' || !snapshot.catalog
        || !snapshot.catalog.choices.some(choice => choice.optionId === optionId)) throw new ProductError('catalog_stale');
    return Object.freeze({ modelOptionId: optionId, expectedCatalogRevision: snapshot.catalog.revision });
}
