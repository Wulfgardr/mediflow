import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));

export async function bundleForNode(entry) {
  const result = await build({ absWorkingDir: root, entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'esm',
    target: 'node24', legalComments: 'none', charset: 'utf8', logLevel: 'silent',
    banner: { js: "import { createRequire as mediflowCreateRequire } from 'node:module';\nconst require = mediflowCreateRequire(import.meta.url);" } });
  return Buffer.from(result.outputFiles[0].contents);
}
