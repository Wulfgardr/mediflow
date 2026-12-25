import 'server-only';
import type { ExecutionTransport } from './execution-contract';
import type { ExecutionDiagnostic } from './execution-transport';

export type QualifiedExecutionHost = Readonly<{
    transport: ExecutionTransport; cwd: string; boundaryQualified(): boolean;
    close(): Promise<boolean>; cleanupComplete(): boolean;
    /** Host-only, bounded observation; not a qualification or publication gate. */
    diagnostic?: (event: ExecutionDiagnostic) => void;
}>;
