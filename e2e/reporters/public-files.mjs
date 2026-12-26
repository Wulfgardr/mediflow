import { isDeepStrictEqual } from 'node:util';

export const playwrightFile = 'playwright-public.json';

export function requirePublicReportShard(shard, stepIndex) {
  const { steps } = shard;
  if (steps[stepIndex].env?.MEDIFLOW_PUBLIC_E2E !== '1') {
    throw new Error('Playwright CI requires the public reporter');
  }
  const gestureReport = '${{ runner.temp }}/web-gestures-public.json';
  const gestures = steps.find(step => step.run === 'nice -n 10 npm run e2e:gesti');
  if (gestures?.env?.GESTURE_PUBLIC_REPORT !== gestureReport) throw new Error('Missing public gesture report');
  const acceptance = steps.find(step => step.name === 'Official UI production acceptance');
  if (!acceptance?.run?.trimEnd().endsWith('RUNNER_TEMP="$RUNNER_TEMP/official-ui" npm run test:e2e -- e2e/official-ui.spec.ts --retries=0 --reporter=./e2e/reporters/playwright.mjs --output=test-results/official-ui')) {
    throw new Error('Missing public acceptance reporter');
  }
  const uploads = steps.filter(step => step.uses?.toLowerCase().startsWith('actions/upload-artifact@'));
  const expected = [
    gestureReport,
    '${{ runner.temp }}/' + playwrightFile + '\n${{ runner.temp }}/official-ui/' + playwrightFile,
    '${{ runner.temp }}/anydoc-http-diagnostic.jsonl',
  ];
  if (uploads.some(step => step.with?.['if-no-files-found'] !== 'error')
    || !isDeepStrictEqual(uploads.map(step => step.with?.path?.trimEnd()), expected)) {
    throw new Error('Unexpected E2E artifact');
  }
  return shard;
}
