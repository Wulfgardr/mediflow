import type { NextConfig } from "next";
import { anyDocDesktopRendererTrace } from './scripts/anydoc-desktop-renderer-trace.mjs'; // @Codex

/* @Codex */
const distDir = process.env.MEDIFLOW_NEXT_DIST_DIR || '.next';

/* WUL-343. La UI decifra PHI nel browser, quindi gli header valgono come
   riduzione di superficie, non come formalita'.

   Due scelte non ovvie, entrambe deliberate:

   - 'unsafe-inline' su script-src e style-src resta necessario finche' Next
     inietta lo script di bootstrap e gli stili critici inline. Toglierlo
     richiede il nonce per-richiesta, che a sua volta richiede un middleware:
     e' un lavoro a se', non un parametro da cambiare qui. Dichiararlo e'
     meglio che ometterlo e credersi coperti.
   - HSTS NON e' emesso di default. L'app e' local-first su 127.0.0.1 in HTTP:
     li' l'header viene ignorato, ma se un giorno la stessa origine venisse
     servita in HTTPS anche una sola volta il browser la inchioderebbe a TLS
     per max-age. Si attiva con MEDIFLOW_ENABLE_HSTS=1, cioe' quando davanti
     c'e' il proxy TLS (scripts/local-api-tls-proxy.mjs). */
const isProduction = process.env.NODE_ENV === 'production';
const hstsEnabled = process.env.MEDIFLOW_ENABLE_HSTS === '1';

/* Il percorso AI del browser passa da /api/proxy/ollama/chat (stessa origine,
   vedi lib/ai-providers/ollama.ts:113-123), ma il loopback resta ammesso per i
   runtime locali che i componenti raggiungono direttamente. ws: serve a HMR in
   sviluppo. */
const connectSrc = [
  "'self'",
  'http://127.0.0.1:*',
  'http://localhost:*',
  ...(isProduction ? [] : ['ws://127.0.0.1:*', 'ws://localhost:*']),
].join(' ');

const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isProduction ? '' : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  `connect-src ${connectSrc}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const securityHeaders = [
  { key: 'Content-Security-Policy', value: contentSecurityPolicy },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(self), geolocation=(), payment=(), usb=()' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  ...(hstsEnabled
    ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }]
    : []),
];

const nextConfig: NextConfig = {
  /* @Codex */
  distDir,
  output: "standalone",
  typescript: isProduction ? { tsconfigPath: 'tsconfig.build.json' } : undefined,
  // The admitted source payload stays immutable across requests and restarts.
  // Next retains its in-memory cache and immutable build seeds; no disk ISR/image cache.
  experimental: { preloadEntriesOnStart: false, isrFlushToDisk: false, proxyClientMaxBodySize: Math.ceil(25 * 1024 * 1024 / 3) * 4 + 16384 },
  /* @Codex */
  outputFileTracingIncludes: {
    "/*": [
      "./package.json",
      "./assets/reference-data/icd11/*",
      "./LICENSE",
      "./CREDITS.md",
      "./app/fonts/*-OFL.txt",
      "./licenses/sharp-libvips/*.txt",
      "./licenses/saxes/LICENSE.txt",
      "./licenses/who-icd11/*.md",
      // Raw scheduler closure; checked against the canonical runtime roster in tests.
      "./scripts/windows-private-directory.mjs",
      "./scripts/windows-launcher-bootstrap/index.mjs",
      "./scripts/windows-launcher-bootstrap/system-directory.c",
      "./scripts/windows-launcher-bootstrap/build.ps1",
      "./scripts/prepare-windows-launcher-bootstrap.mjs",
      "./scripts/windows-launcher-bootstrap/prebuilds/win32-x64/manifest.json",
      "./scripts/windows-launcher-bootstrap/prebuilds/win32-x64/system-directory.node",
      "./scripts/windows-launcher-bootstrap/prebuilds/win32-arm64/manifest.json",
      "./scripts/windows-launcher-bootstrap/prebuilds/win32-arm64/system-directory.node",
      "./scripts/run-scheduled-backup.mjs",
      "./scripts/backup-destination-policy.mjs",
      "./scripts/scheduled-backup-date-fields.mjs",
      "./lib/sqlite-maintenance-admission.mjs",
      "./lib/sqlite-durability.mjs",
      "./lib/backup-artifact.ts",
      "./lib/backup-row-layout.ts",
      "./lib/entry-revision-backup.ts",
      "./lib/diary-revision-envelope.ts",
      "./lib/security/attachment-file-envelope.ts",
      "./lib/attachment-payload.ts",
      "./lib/backup-audit.ts",
      "./lib/agent-cassette-contract.ts",
      "./lib/agent-cassette-crypto.ts",
      "./lib/therapy-status-command-backup.ts",
      "./lib/therapy-status-command-contract.ts",
      "./lib/ambulatory-destructive-command-backup.ts",
      "./lib/ambulatory-destructive-command-contract.ts",
      "./lib/exemption-import-receipt.ts",
      "./lib/exemption-import-contract.ts",
      "./lib/reference-data/prosthetics-catalog-backup.ts",
      "./lib/reference-data/prosthetics-catalog-contract.ts",
      "./lib/reference-data/prosthetics-import-options.ts",
      "./lib/is-record.ts",
      "./lib/reference-data/prosthetics-snapshot.ts",
      "./lib/attachment-path.ts",
      "./node_modules/better-sqlite3/package.json",
      "./node_modules/better-sqlite3/build/Release/better_sqlite3.node",
      "./node_modules/better-sqlite3/lib/index.js",
      "./node_modules/better-sqlite3/lib/database.js",
      "./node_modules/better-sqlite3/lib/sqlite-error.js",
      "./node_modules/better-sqlite3/lib/util.js",
      "./node_modules/better-sqlite3/lib/methods/aggregate.js",
      "./node_modules/better-sqlite3/lib/methods/backup.js",
      "./node_modules/better-sqlite3/lib/methods/function.js",
      "./node_modules/better-sqlite3/lib/methods/inspect.js",
      "./node_modules/better-sqlite3/lib/methods/pragma.js",
      "./node_modules/better-sqlite3/lib/methods/serialize.js",
      "./node_modules/better-sqlite3/lib/methods/table.js",
      "./node_modules/better-sqlite3/lib/methods/transaction.js",
      "./node_modules/better-sqlite3/lib/methods/wrappers.js",
      "./node_modules/bindings/package.json",
      "./node_modules/bindings/bindings.js",
      "./node_modules/file-uri-to-path/package.json",
      "./node_modules/file-uri-to-path/index.js",
      "./scripts/gliner-redaction-worker.py", // @Codex: code only; model stays outside the bundle.
      "./scripts/node-runtime-contract.mjs",
      "./.nvmrc",
      "./scripts/document-child-launcher.mjs",
      "./scripts/seatbelt-profile.mjs",
      "./scripts/document-windows-sandbox.mjs",
      "./scripts/document-child-network-guard.mjs",
      "./scripts/anydoc-local-extraction-worker.mjs",
      "./scripts/anydoc-pdf-page-worker.mjs",
      "./scripts/pdf-cda-reader.mjs",
      "./node_modules/saxes/**/*",
      "./node_modules/xmlchars/**/*",
      "./lib/pdf-raster-preflight.mjs",
      "./scripts/anydoc-tesseract-artifacts.json", // @Codex
      "./scripts/anydoc-pdf-renderer-profiles.json", // @Codex
      "./node_modules/mediflow-ocr-tesseract/**/*", // @Codex: optional offline artifacts
      "./scripts/apple-vision-ocr.swift",
      "./node_modules/pdf-lib/**/*",
      "./node_modules/@pdf-lib/**/*",
      "./node_modules/pdfjs-dist/package.json",
      "./node_modules/pdfjs-dist/legacy/build/**/*",
      "./node_modules/pdfjs-dist/standard_fonts/*",
      "./node_modules/sharp/**/*",
      "./node_modules/detect-libc/**/*",
      "./node_modules/.pnpm/node_modules/semver/**/*",
      "./node_modules/@img/**/*",
      "./node_modules/@firecrawl/anydoc*/**/*",
      "./node_modules/@mediflow/web-auth-lifecycle-owner/**/*",
      "./node_modules/@napi-rs/canvas/**/*",
      "./node_modules/@napi-rs/canvas-darwin-arm64/**/*",
      ...anyDocDesktopRendererTrace(process.platform, process.arch), // @Codex: explicit target binding closure
      ...(process.platform === "win32" ? ["./scripts/document-windows-sandbox/launcher-x64.exe"] : []),
    ],
  },
  /* @Codex */
  outputFileTracingExcludes: {
    "**": [
      // Keep source tests and historical evidence, not their copies in the Web runtime.
      "./{app,components,hooks,lib,packages,scripts}/**/*.test.*",
      "./{test,tests,screenshots}/**/*",
      "./lib/fixtures/archive-v090/**/*",
      // Next matches common excludes by substring: e2e/** also removes .next-e2e server chunks.
      "./e2e/**/*.ts", "./e2e/fixtures/**/*", "./e2e/quarantine.json",
    ],
    "/*": [
      // @Codex: Treatment runtime/model data are external, explicitly provisioned objects.
      "./**/*.safetensors",
      "./**/*.gguf",
      "./**/.venv/**",
      "./**/site-packages/**",
      "./**/__pycache__/**",
      "./**/.env*",
      "./*.db",
      "./*.sqlite",
      "./*.sqlite3",
      "./tmp",
      "./tmp/**/*",
      "./tmp-*",
      "./tmp-*/**/*",
      "./docs/**/*",
      "./oss-assets/**/*",
      "./PLANS.md",
      "./README.md",
      "./ARCHITECTURE.md",
      "./SECURITY.md",
      "./CONTRIBUTING.md",
      "./CHANGELOG.md",
    ],
    "/api/*": [
      "./*.db",
      "./*.sqlite",
      "./*.sqlite3",
      "./tmp",
      "./tmp/**/*",
      "./tmp-*",
      "./tmp-*/**/*",
      "./docs/**/*",
      "./oss-assets/**/*",
      "./PLANS.md",
      "./README.md",
      "./ARCHITECTURE.md",
      "./SECURITY.md",
      "./CONTRIBUTING.md",
      "./CHANGELOG.md",
    ],
  },
  /* WUL-343 */
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
  turbopack: {},
  serverExternalPackages: ['@mediflow/web-auth-lifecycle-owner'],
  webpack: (config) => {
    config.resolve.alias.canvas = false;
    return config;
  },
};

export default nextConfig;
