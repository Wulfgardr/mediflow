/* @Codex */
import { after, NextResponse } from 'next/server';
/* @Codex */
import {
  getAppBranch,
  getAppFingerprint,
  getAppRevision,
  getAppSourceFingerprint,
  getAppWorktreeHash,
} from '@/lib/app-revision';
/* @Codex */
import { presentedWebSessionProof } from '@/lib/security/web-session-proof';

/* @Codex */
export const dynamic = 'force-dynamic';

/* @Codex */
export async function GET(request: Request) {
  /* @Codex */
  const hasProof = presentedWebSessionProof(request.headers) !== null;
  const session = hasProof ? await (await import('@/lib/security/server-auth')).requireSession() : null;
  if (!hasProof) after(async () => { await import('@/lib/security/server-auth'); });

  return NextResponse.json(
    {
      revision: getAppRevision(),
      sourceFingerprint: getAppSourceFingerprint(),
      fingerprint: getAppFingerprint(),
      ...(session
        ? {
            branch: getAppBranch(),
            worktreeHash: getAppWorktreeHash(),
          }
        : {}),
    },
    {
      headers: {
        'Cache-Control': 'no-store, must-revalidate',
      },
    }
  );
}
