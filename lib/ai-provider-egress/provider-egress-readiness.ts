import 'server-only';
import { readRedactionReadiness } from '../ai-preparation/redaction-readiness';
import { syntheticBenchReadiness } from '../ai-preparation/synthetic-bench-recognizer';
import type { ProviderEgressDependencies } from './provider-egress-boundary';

export function providerEgressReadiness({ observed, recognizer, dataClass }: Parameters<ProviderEgressDependencies['readReadiness']>[0]) {
    return recognizer === 'synthetic_bench' ? syntheticBenchReadiness(dataClass) : readRedactionReadiness(observed);
}
