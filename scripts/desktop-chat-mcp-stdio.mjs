import './register-strip-types-loader.mjs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { desktopChatUnavailable } from './desktop-chat-unavailable.mjs';

const TRANSPORT_FILES = Object.freeze(['package-lock.json', 'scripts/desktop-chat-mcp-stdio.mjs', 'scripts/desktop-chat-host.mjs', 'scripts/desktop-chat-unavailable.mjs', 'scripts/desktop-chat-child.mjs',
    'scripts/register-strip-types-loader.mjs', 'scripts/local-ui-runtime.mjs', 'lib/bounded-request-body.ts',
    'packages/aip/src/operation-rpc.ts', 'packages/aip/src/desktop-chat-channel.ts', 'packages/mcp/src/desktop-chat-ipc.ts',
    'packages/mcp/src/desktop-chat-server.ts', 'packages/mcp/src/desktop-chat-proposal-tools.ts', 'packages/mcp/src/local-ui-contract.ts', 'packages/agent-client/src/credentials.ts',
    'packages/agent-client/src/agent-link.ts', 'plugins/mediflow-desktop/src/card-resource.mjs', 'plugins/mediflow-desktop/src/card.html', 'plugins/mediflow-desktop/src/card.mjs']);

function transportFingerprint() {
    const hash = createHash('sha256');
    for (const file of TRANSPORT_FILES) {
        hash.update(file).update(createHash('sha256').update(readFileSync(new URL('../' + file, import.meta.url))).digest());
    }
    return hash.digest('hex');
}

try {
    const { runDesktopChat } = await import('./desktop-chat-host.mjs');
    const sourceRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
    await runDesktopChat({ argv: process.argv.slice(2), fingerprint: transportFingerprint(), childCwd: sourceRoot,
        child: new URL('./desktop-chat-child.mjs', import.meta.url),
        childExecArgv: ['--disable-warning=ExperimentalWarning', '--import', new URL('./register-strip-types-loader.mjs', import.meta.url).href],
        navigation: { sourceRoot, dataDir: process.env.MEDIFLOW_DATA_DIR, revision: process.env.MEDIFLOW_PLUGIN_EXPECTED_REVISION } });
} catch { desktopChatUnavailable(); }
