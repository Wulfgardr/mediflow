import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import ts from 'typescript';

export class TestNextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
        return new TestNextResponse(JSON.stringify(body), { ...init, headers: { 'content-type': 'application/json', ...(init?.headers as Record<string, string> | undefined) } });
    }
}
export const testApiFailure = (code: string, error: string, status: number) => TestNextResponse.json({ code, error }, { status });

/** Loads a route or HTTP helper with explicit test doubles for each import; an unlisted import fails the test. */
export function loadModuleWith<T>(file: string, imports: Readonly<Record<string, unknown>>): T {
    const module = { exports: {} as T };
    const compiled = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const all: Record<string, unknown> = { 'server-only': {}, 'node:crypto': nodeCrypto, ...imports };
    const run = runInThisContext(`(function (module, exports, require) {${compiled.outputText}\n})`, { filename: file }) as
        (module: unknown, exports: unknown, require: (key: string) => unknown) => void;
    run(module, module.exports, (key: string) => { assert.ok(Object.hasOwn(all, key), key); return all[key]; });
    return module.exports;
}
