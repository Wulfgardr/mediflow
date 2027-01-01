import { egressIdentifierSpans, type EgressEntityCounts, type EgressGateStatus, type EvaluateEgressInput } from './ai-egress-gate';

export interface EgressGateResult {
    status: EgressGateStatus;
    redactedText?: string;
    entityCounts: EgressEntityCounts;
    rehydrationMap?: Map<string, string>;
}

export function evaluateEgress(input: EvaluateEgressInput): EgressGateResult {
    const entityCounts: EgressEntityCounts = {};
    const rehydrationMap = new Map<string, string>();
    const tokensByEntity = new Map<string, Map<string, string>>();
    let redactedText = '', cursor = 0;
    for (const { start, end, entity } of egressIdentifierSpans(input)) {
        const value = input.text.slice(start, end);
        let tokens = tokensByEntity.get(entity);
        if (!tokens) {
            tokens = new Map<string, string>();
            tokensByEntity.set(entity, tokens);
        }
        let token = tokens.get(value);
        if (!token) {
            token = `{{${tokenLabel(entity)}_${tokens.size + 1}}}`;
            tokens.set(value, token);
            rehydrationMap.set(token, value);
        }
        entityCounts[entity] = (entityCounts[entity] ?? 0) + 1;
        redactedText += input.text.slice(cursor, start) + token;
        cursor = end;
    }
    redactedText += input.text.slice(cursor);
    return {
        status: 'closed_pending_redaction_lane',
        redactedText,
        entityCounts,
        rehydrationMap,
    };
}

function tokenLabel(entity: string): string {
    return {
        address: 'INDIRIZZO',
        birth_date: 'DATA_NASCITA',
        codice_fiscale: 'CF',
        codice_fiscale_candidate: 'CF_CANDIDATO',
        document_name: 'DOCUMENTO',
        email: 'EMAIL',
        known_name: 'PERSONA',
        nosologico: 'NOSOLOGICO',
        nre: 'NRE',
        organization: 'STRUTTURA',
        phone: 'TELEFONO',
        team: 'TEAM',
    }[entity] ?? entity.toUpperCase();
}
