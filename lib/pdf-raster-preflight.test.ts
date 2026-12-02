import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

test('checking a normalized glyph does not load the PDF parser', () => {
    const preflight = new URL('./pdf-raster-preflight.mjs', import.meta.url).href;
    execFileSync(process.execPath, ['--input-type=module', '--eval', `
        import assert from 'node:assert/strict';
        import { registerHooks } from 'node:module';
        registerHooks({
            resolve(specifier, context, nextResolve) {
                assert.notEqual(specifier, 'pdf-lib');
                return nextResolve(specifier, context);
            },
        });
        const { hasUnresolvedPdfGlyph } = await import(${JSON.stringify(preflight)});
        assert.equal(hasUnresolvedPdfGlyph([44], [[[{ isInFont: false, unicode: '1' }]]]), true);
    `]);
});
