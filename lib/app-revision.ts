import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

type StandaloneBuildIdentity = Readonly<{ revision: string; branch: string; worktreeHash: string; sourceFingerprint: string }>;

function readStandaloneBuildIdentity(): StandaloneBuildIdentity | null {
  if (!process.env.__NEXT_PRIVATE_STANDALONE_CONFIG) return null;
  try {
    const identity = JSON.parse(readFileSync(path.join(process.cwd(), 'mediflow-build-identity.json'), 'utf8'));
    const fields = [identity?.revision, identity?.branch, identity?.worktreeHash, identity?.sourceFingerprint];
    return identity?.schemaVersion === 1 && fields.every(field => typeof field === 'string' && field.length > 0) ? identity : null;
  } catch {
    return null;
  }
}

const STANDALONE_BUILD_IDENTITY = readStandaloneBuildIdentity();

function readGitValue(command: string, fallback = 'unknown') {
  try {
    const value = execSync(command, {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();

    return value || fallback;
  } catch {
    return fallback;
  }
}

const APP_REVISION = STANDALONE_BUILD_IDENTITY?.revision.slice(0, 12) || process.env.MEDIFLOW_APP_REVISION || readGitValue('git rev-parse --short=12 HEAD');
const APP_BRANCH = STANDALONE_BUILD_IDENTITY?.branch || process.env.MEDIFLOW_APP_BRANCH || readGitValue('git branch --show-current');
const APP_WORKTREE_HASH = (() => {
  if (STANDALONE_BUILD_IDENTITY) return STANDALONE_BUILD_IDENTITY.worktreeHash;
  if (process.env.MEDIFLOW_APP_WORKTREE_HASH) {
    return process.env.MEDIFLOW_APP_WORKTREE_HASH;
  }

  const status = readGitValue('git status --porcelain=v1', '');
  if (!status) return 'clean';

  return createHash('sha1').update(status).digest('hex').slice(0, 12);
})();
const APP_SOURCE_FINGERPRINT = STANDALONE_BUILD_IDENTITY?.sourceFingerprint
  || process.env.MEDIFLOW_APP_SOURCE_FINGERPRINT || `${APP_BRANCH}@${APP_REVISION}:${APP_WORKTREE_HASH}`;
const APP_FINGERPRINT = STANDALONE_BUILD_IDENTITY?.sourceFingerprint || process.env.MEDIFLOW_APP_FINGERPRINT || APP_SOURCE_FINGERPRINT;

export function getAppRevision() {
  return APP_REVISION;
}

export function getAppBranch() {
  return APP_BRANCH;
}

export function getAppWorktreeHash() {
  return APP_WORKTREE_HASH;
}

export function getAppSourceFingerprint() {
  return APP_SOURCE_FINGERPRINT;
}

export function getAppFingerprint() {
  return APP_FINGERPRINT;
}

export type PublicAppRevisionSummary = {
  revision: string;
  sourceFingerprint: string;
  fingerprint: string;
};

export function getPublicAppRevisionSummary(): PublicAppRevisionSummary {
  return {
    revision: getAppRevision(),
    sourceFingerprint: getAppSourceFingerprint(),
    fingerprint: getAppFingerprint(),
  };
}
