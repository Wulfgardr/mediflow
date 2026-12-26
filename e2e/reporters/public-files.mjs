import { isDeepStrictEqual } from 'node:util';

export const playwrightFile = 'playwright-public.json';

export function assertPublicReports(workflow, stepIndex) {
  if (workflow.jobs['e2e-shard'].steps[stepIndex].env.MEDIFLOW_PUBLIC_E2E !== '1') {
    throw new Error('Playwright CI requires the public reporter');
  }
  const gestureReport = '${{ runner.temp }}/web-gestures-public.json';
  const gestures = workflow.jobs['e2e-acceptance'].steps.find(step => step.run === 'nice -n 10 npm run e2e:gesti');
  if (gestures?.env?.GESTURE_PUBLIC_REPORT !== gestureReport) throw new Error('Missing public gesture report');
  for (const job of ['e2e-shard', 'e2e-acceptance']) {
    const uploads = workflow.jobs[job].steps.filter(step => step.uses?.toLowerCase().startsWith('actions/upload-artifact@'));
    const expected = ['${{ runner.temp }}/' + playwrightFile];
    if (job === 'e2e-acceptance') expected.push(gestureReport);
    if (uploads.some(step => step.with?.['if-no-files-found'] !== 'error')
      || !isDeepStrictEqual(uploads.map(step => step.with?.path).sort(), expected)) {
      throw new Error(`Unexpected E2E artifact in ${job}`);
    }
  }
}
