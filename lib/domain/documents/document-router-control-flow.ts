import { isDocumentRouterMode, type DocumentRouterControlFlowMode } from '../../insight-parameters-contract';
export type { DocumentRouterControlFlowMode } from '../../insight-parameters-contract';

export const DOCUMENT_ROUTER_CONTROL_FLOW_SETTING_KEY = 'documentRouterControlFlow';



export const DEFAULT_DOCUMENT_ROUTER_CONTROL_FLOW_MODE: DocumentRouterControlFlowMode = 'shadow';

export function parseDocumentRouterControlFlowMode(value: unknown): DocumentRouterControlFlowMode {
    return isDocumentRouterMode(value)
        ? value
        : DEFAULT_DOCUMENT_ROUTER_CONTROL_FLOW_MODE;
}
