import assert from 'node:assert/strict';
import test from 'node:test';

import {
    DEFAULT_DOCUMENT_ROUTER_CONTROL_FLOW_MODE,
    parseDocumentRouterControlFlowMode,
} from './document-router-control-flow';

test('control-flow defaults missing or invalid settings to shadow', () => {
    assert.equal(parseDocumentRouterControlFlowMode(undefined), DEFAULT_DOCUMENT_ROUTER_CONTROL_FLOW_MODE);
    assert.equal(parseDocumentRouterControlFlowMode('unexpected'), 'shadow');
});
