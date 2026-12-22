import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { retiredRouteFiles } from './check-never-regress.mjs';

test('retired routes have no handlers in the application', () => {
    assert.deepEqual(retiredRouteFiles(fs.globSync('app/**/route.*')), []);
});

test('rejects reintroduction even through a route group, dynamic path or catch-all', () => {
    const retired = [
        'app/api/ocr/extract/route.ts',
        'app/api/pdf-extract/route.js',
        'app/api/attachments/[attachmentId]/ocr-replay/route.ts',
        'app/api/proxy/ollama/generate/route.ts',
        'app/api/ai/pull/route.ts',
        'app/api/system/redaction/route.ts',
        'app/(legacy)/api/ocr/[operation]/route.ts',
        'app/api/attachments/[...path]/route.ts',
        'app\\api\\ai\\[[...path]]\\route.js',
    ];
    assert.deepEqual(retiredRouteFiles([...retired,
        'app/api/proxy/ollama/chat/route.ts', 'app/api/ai/models/route.ts',
        'app/api/attachments/[id]/route.ts',
    ]), retired);
});
