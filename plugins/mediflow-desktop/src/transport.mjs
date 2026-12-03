import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runDesktopChat } from '../../../scripts/desktop-chat-host.mjs';
import { desktopChatUnavailable } from '../../../scripts/desktop-chat-unavailable.mjs';
import { verifyDesktopPackage } from './package-ledger.mjs';

try {
  if (process.execArgv.length) throw new Error();
  const directory = fileURLToPath(new URL('.', import.meta.url));
  const { fingerprint, runtime } = verifyDesktopPackage(fs.realpathSync(directory));
  if (fs.realpathSync(process.execPath) !== runtime.nodePath) throw new Error();
  await runDesktopChat({ argv: process.argv.slice(2), fingerprint, childCwd: directory, childExecArgv: [],
    child: new URL('./desktop-chat-child.mjs', import.meta.url),
    navigation: { sourceRoot: runtime.sourceRoot, dataDir: runtime.dataDir, revision: runtime.revision } });
} catch { desktopChatUnavailable(); }
