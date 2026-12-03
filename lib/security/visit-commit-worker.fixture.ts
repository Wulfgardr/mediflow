import { parentPort, workerData } from 'node:worker_threads';
import { dbServer, openDbServer } from '../db-server';
import { getWhoCatalogStore } from '../reference-data/icd11-embedded-production';
import { commitVisit, VisitCommitDenied } from '../visit-commit';
import type { VisitCommit } from '../visit-commit-contract';

const { command, authority } = workerData as { command: VisitCommit; authority: Parameters<typeof commitVisit>[2] };
openDbServer();
const who = getWhoCatalogStore();
const port = parentPort!;
port.once('message', () => {
    try {
        const value = commitVisit(command, command.patientId, authority);
        port.postMessage({ status: 200, value });
    } catch (error) {
        if (!(error instanceof VisitCommitDenied)) throw error;
        port.postMessage({ status: error.status, value: error.value });
    } finally { who.close(); dbServer.$client.close(); port.close(); }
});
port.postMessage('ready');
