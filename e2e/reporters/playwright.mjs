import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sourcePath } from '../../scripts/e2e-quarantine.mjs';
import { playwrightFile } from './public-files.mjs';

function source(location) {
  const path = sourcePath(location.file);
  return {
    file: /^e2e\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.spec\.ts$/u.test(path) ? path : null,
    line: Number.isSafeInteger(location.line) ? location.line : null,
    column: Number.isSafeInteger(location.column) ? location.column : null,
  };
}

function summary(test) {
  return {
    ...source(test.location),
    expected: test.expectedStatus,
    outcome: test.outcome(),
    quarantine: test.annotations.some(entry => entry.type === 'quarantine'),
    attempts: test.results.map(result => ({
      retry: result.retry,
      status: result.status,
      durationMs: result.duration,
      errors: result.errors.map(error => error.location ? source(error.location) : null),
    })),
  };
}

export default class PublicReport {
  globalErrors = 0;
  printsToStdio() { return true; }
  onBegin(_config, suite) { this.suite = suite; }
  onError() { this.globalErrors++; }
  onTestEnd(test, result) {
    if (result.status === test.expectedStatus || result.status === 'skipped') return;
    const { file, line, column } = source(test.location);
    console.log(`${result.status} ${file ?? 'test'}:${line}:${column} (attempt ${result.retry + 1})`);
  }
  onEnd(result) {
    const tests = this.suite.allTests().map(summary);
    const report = { status: result.status, globalErrors: this.globalErrors, tests };
    writeFileSync(join(process.env.RUNNER_TEMP, playwrightFile), JSON.stringify(report, null, 2), { flag: 'wx', mode: 0o600 });
    console.log(`Playwright: ${tests.length} tests, ${tests.filter(test => test.outcome === 'unexpected').length} unexpected, ${report.status}`);
  }
}
