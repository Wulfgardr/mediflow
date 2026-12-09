export const DOCUMENT_INTELLIGENCE_NEGATIVE_REASONS = [
    'negated',
    'family_history',
    'historical_only',
    'administrative_noise',
    'uncertain',
] as const;

export type DocumentIntelligenceNegativeReason = typeof DOCUMENT_INTELLIGENCE_NEGATIVE_REASONS[number];
