import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  parseHexColor,
  contrastRatio,
  mixHexColors,
  resolveColor,
  evaluateContract,
  formatReport,
  loadTokens,
  loadCssMirror,
  loadGlobalStyles,
  parseCssBlocks,
  expectedMirror,
  verifyCssMirror,
  verifyGlobalStyles,
  ACTIVE_ALIASES,
  PALETTE_ALLOWLIST,
  paletteFingerprint,
  scanPalette,
  scanPaletteSource,
  buildContract,
  SCROLLBAR_THUMB_RATIO,
  verifyScrollbarSource,
  loadScrollbarSources,
} from './check-lume-tokens.mjs';

function validTokens() {
  return structuredClone(loadTokens());
}

test('WCAG primitives match known reference values', () => {
  assert.equal(Math.round(contrastRatio('#000000', '#ffffff')), 21);
  assert.equal(contrastRatio('#abcdef', '#abcdef'), 1);
  assert.deepEqual(parseHexColor('#33506b'), { r: 0x33, g: 0x50, b: 0x6b });
  assert.equal(mixHexColors('#ffffff', 0.5, '#000000'), '#808080');
  assert.throws(() => mixHexColors('#ffffff', 1.1, '#000000'), /invalid color-mix weight/);
});

test('committed token source passes the whole contract', () => {
  const result = evaluateContract(loadTokens());
  assert.equal(result.pass, true);
  assert.equal(result.checks.length, 146);
  assert.ok(result.checks.every((c) => c.ratio >= c.minRatio));
  const bind = result.checks.find(
    (c) => c.register === 'giorno' && c.label === 'ink.muted on surface.chrome',
  );
  assert.equal(bind.ratio.toFixed(3), '5.449');
  const warningTint = result.checks.find(
    (c) => c.register === 'giorno' && c.label === 'signal.warning text on 10% signal tint',
  );
  assert.equal(warningTint.ratio.toFixed(3), '8.437');
  assert.ok(
    result.checks
      .filter((c) => c.signal)
      .every((c) => c.ratio >= 4.5 && c.measuredText && c.measuredBackground),
  );
  assert.match(formatReport(result), /CONTRACT VIOLATED|OK/);
});

test('inline valid tokens pass and report is deterministic', () => {
  const result = evaluateContract(validTokens());
  assert.equal(result.pass, true);
  assert.equal(formatReport(result), formatReport(evaluateContract(validTokens())));
});

test('missing required token fails closed', () => {
  const broken = validTokens();
  delete broken.signal.warning;
  assert.throws(() => evaluateContract(broken), /missing token: signal\.warning/);
  assert.throws(() => resolveColor(broken, 'signal.warning'), /missing token/);
  const missingInk = validTokens();
  delete missingInk.register.giorno.ink.pencil;
  assert.throws(() => evaluateContract(missingInk), /missing token: register\.giorno\.ink\.pencil/);
});

test('malformed color value fails closed', () => {
  const broken = validTokens();
  broken.register.grafite.surface.focal.$value = 'rgb(1,2,3)';
  assert.throws(() => evaluateContract(broken), /malformed color/);
  assert.throws(() => parseHexColor('#fff'), /malformed color/);
});

test('a deliberately low-contrast pair is reported as a violation', () => {
  const failing = validTokens();
  failing.register.giorno.ink.muted.$value = '#c8ccd0';
  const result = evaluateContract(failing);
  assert.equal(result.pass, false);
  const bad = result.checks.find(
    (c) => c.register === 'giorno' && c.label === 'ink.muted on surface.chrome',
  );
  assert.equal(bad.pass, false);
  assert.ok(bad.ratio < 4.5);
  assert.match(formatReport(result), /CONTRACT VIOLATED/);
});

test('parseCssBlocks strips comments and reads namespaced + alias declarations', () => {
  const blocks = parseCssBlocks('/* x */\n:root { --lume-a: #fff; --lume-b: var(--lume-a); }');
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].selector, ':root');
  assert.equal(blocks[0].decls.get('--lume-a'), '#fff');
  assert.equal(blocks[0].decls.get('--lume-b'), 'var(--lume-a)');
});

test('committed CSS mirror matches the committed token source', () => {
  const summary = verifyCssMirror(loadTokens(), loadCssMirror());
  assert.equal(summary.tokens, expectedMirror(loadTokens()).size);
  assert.equal(summary.tokens, 100);
  assert.equal(summary.aliases, ACTIVE_ALIASES.length);
});

test('a drifted mirror value fails closed', () => {
  const css = loadCssMirror().replace('--lume-giorno-surface-canvas: #e8eaee;', '--lume-giorno-surface-canvas: #ffffff;');
  assert.throws(() => verifyCssMirror(loadTokens(), css), /mirror drift: --lume-giorno-surface-canvas/);
  const elevatedRail = loadCssMirror().replace('--lume-grafite-record-rail: #16191d;', '--lume-grafite-record-rail: #1f2228;');
  assert.throws(() => verifyCssMirror(loadTokens(), elevatedRail), /mirror drift: --lume-grafite-record-rail/);
  assert.throws(() => verifyCssMirror(loadTokens(), `${css}\n:root { --lume-giorno-surface-canvas: #e8eaee }`), /duplicate token/);
});

test('a mirror missing a namespaced token fails closed', () => {
  const css = loadCssMirror().replace('--lume-grafite-ink-muted: #a3acb8;', '');
  assert.throws(() => verifyCssMirror(loadTokens(), css), /mirror missing token: --lume-grafite-ink-muted/);
});

test('a mirror missing the :root (giorno) active alias fails closed', () => {
  const css = loadCssMirror().replace('--lume-surface-canvas: var(--lume-giorno-surface-canvas);', '');
  assert.throws(() => verifyCssMirror(loadTokens(), css), /missing active alias --lume-surface-canvas in :root\/giorno/);
});

test('a mirror whose .dark alias points at the wrong register fails closed', () => {
  const css = loadCssMirror().replace('--lume-ink: var(--lume-grafite-ink-primary);', '--lume-ink: var(--lume-giorno-ink-primary);');
  assert.throws(() => verifyCssMirror(loadTokens(), css), /alias --lume-ink in \.dark\/grafite/);
});

test('committed global CSS pins the listed semantic, scrim and shadow source recipes', () => {
  const summary = verifyGlobalStyles(loadGlobalStyles());
  assert.deepEqual(summary, { recipes: 11, semanticRecipes: 7, scrimRecipes: 2, shadowRecipes: 2 });
  assert.equal(PALETTE_ALLOWLIST.some((entry) => entry.path === 'app/globals.css'), false);
  const palette = scanPaletteSource({
    relativePath: 'app/globals.css',
    source: loadGlobalStyles(),
    tokens: loadTokens(),
  });
  assert.deepEqual(palette.violations, []);
  assert.deepEqual(palette.allowlistIssues, []);
});

test('global CSS rejects raw warning text instead of the measured 60% recipe', () => {
  const css = loadGlobalStyles().replace(
    'color: color-mix(in srgb, var(--lume-signal-warning) 60%, var(--lume-ink));',
    'color: var(--lume-signal-warning);',
  );
  assert.throws(() => verifyGlobalStyles(css), /global CSS \.graphite-chip-tone-warning color is var\(--lume-signal-warning\)/);
});

test('global CSS fails closed when a required selector or declaration is missing', () => {
  const missingSelector = loadGlobalStyles().replace('.mf-alert-critical {', '.mf-alert-critical-missing {');
  assert.throws(() => verifyGlobalStyles(missingSelector), /global CSS requires exactly one \.mf-alert-critical rule/);

  const missingDeclaration = loadGlobalStyles().replace(
    '.mf-alert-success {\n  border-color: color-mix(in srgb, var(--lume-signal-success) 30%, transparent);\n',
    '.mf-alert-success {\n',
  );
  assert.throws(() => verifyGlobalStyles(missingDeclaration), /global CSS \.mf-alert-success missing border-color/);
});

test('global CSS rejects conditional recipes, override selectors and cascade shorthands', () => {
  const conditional = loadGlobalStyles().replace(
    /(\.mf-alert-critical \{[^}]+\})/,
    '@media print { $1 }',
  );
  assert.throws(() => verifyGlobalStyles(conditional), /global CSS \.mf-alert-critical must not be conditional/);

  const override = `${loadGlobalStyles()}\n.dark .mf-alert-warning { color: var(--lume-ink) !important; }\n`;
  assert.throws(() => verifyGlobalStyles(override), /global CSS \.mf-alert-warning has a non-canonical override selector/);

  const shorthand = loadGlobalStyles().replace(
    '.mf-alert-success {',
    '.mf-alert-success {\n  background: transparent;',
  );
  assert.throws(() => verifyGlobalStyles(shorthand), /global CSS \.mf-alert-success has an interfering background shorthand/);
});

test('global CSS protects scrim and shadow selectors from conditional or non-canonical overrides', () => {
  const conditionalScrim = loadGlobalStyles().replace(
    /(\.mf-modal-backdrop \{[^}]+\})/,
    '@media print { $1 }',
  );
  assert.throws(() => verifyGlobalStyles(conditionalScrim), /global CSS \.mf-modal-backdrop must not be conditional/);

  const shadowOverride = `${loadGlobalStyles()}\n.dark .mf-popover { box-shadow: none; }\n`;
  assert.throws(() => verifyGlobalStyles(shadowOverride), /global CSS \.mf-popover has a non-canonical override selector/);
});

test('global CSS rejects destructive shorthands only on governed selectors', () => {
  const borderShorthand = loadGlobalStyles().replace(
    '.mf-alert-success {',
    '.mf-alert-success {\n  border: none;',
  );
  assert.throws(() => verifyGlobalStyles(borderShorthand), /global CSS \.mf-alert-success has an interfering border shorthand/);

  const sideBorderShorthand = loadGlobalStyles().replace(
    '.mf-alert-success {',
    '.mf-alert-success {\n  border-top: none;',
  );
  assert.throws(() => verifyGlobalStyles(sideBorderShorthand), /global CSS \.mf-alert-success has an interfering border shorthand/);

  const uppercaseColor = loadGlobalStyles().replace(
    '.mf-alert-success {',
    '.mf-alert-success {\n  COLOR: var(--lume-signal-critical);',
  );
  assert.throws(() => verifyGlobalStyles(uppercaseColor), /global CSS \.mf-alert-success has duplicate declarations/);

  const uppercaseBorder = loadGlobalStyles().replace(
    '.mf-alert-success {',
    '.mf-alert-success {\n  BORDER: none;',
  );
  assert.throws(() => verifyGlobalStyles(uppercaseBorder), /global CSS \.mf-alert-success has an interfering border shorthand/);

  const allShorthand = loadGlobalStyles().replace(
    '.mf-alert-success {',
    '.mf-alert-success {\n  ALL: unset;',
  );
  assert.throws(() => verifyGlobalStyles(allShorthand), /global CSS \.mf-alert-success has an interfering all shorthand/);

  const unrelatedFallback = `${loadGlobalStyles()}\n.unrelated { color: var(--lume-ink); color: inherit; }\n`;
  assert.doesNotThrow(() => verifyGlobalStyles(unrelatedFallback));
});

test('global CSS rejects a light Grafite scrim or an unmeasured warning recipe', () => {
  const lightScrim = loadGlobalStyles().replace(
    'var(--lume-guardia-surface-chrome) 78%',
    'var(--lume-giorno-ink-primary) 78%',
  );
  assert.throws(() => verifyGlobalStyles(lightScrim), /global CSS :root\.dark \.mf-modal-backdrop background/);

  const unmeasuredWarning = loadGlobalStyles().replace(
    'var(--lume-signal-warning) 60%, var(--lume-ink)',
    'var(--lume-signal-warning) 70%, var(--lume-ink)',
  );
  assert.throws(() => verifyGlobalStyles(unmeasuredWarning), /global CSS \.graphite-chip-tone-warning color/);
});

test('palette guard catches an out-of-contract hex literal', () => {
  const result = scanPaletteSource({
    relativePath: 'components/example.tsx',
    source: 'const example = <div style={{ color: "#123456" }} />;',
    tokens: validTokens(),
    allowlist: [],
  });
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].value, '#123456');
});

test('palette guard catches a Tailwind palette utility', () => {
  const result = scanPaletteSource({
    relativePath: 'components/example.tsx',
    source: 'const example = <div className="bg-blue-500" />;',
    tokens: validTokens(),
    allowlist: [],
  });
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].kind, 'utility Tailwind');
});

test('palette guard catches neutral and fixed Tailwind color utilities', () => {
  const result = scanPaletteSource({
    relativePath: 'components/example.tsx',
    source: 'const example = <div className="bg-slate-500 text-gray-700 border-white bg-black/50" />;',
    tokens: validTokens(),
    allowlist: [],
  });
  assert.equal(result.violations.length, 4);
  assert.deepEqual(result.violations.map((finding) => finding.value).sort(), [
    'bg-black/50',
    'bg-slate-500',
    'border-white',
    'text-gray-700',
  ]);
});

test('palette guard accepts a declared Lume token, transparent, currentColor and non-color utilities', () => {
  const result = scanPaletteSource({
    relativePath: 'components/example.tsx',
    source: 'const example = <div className="bg-transparent text-current whitespace-nowrap" style={{ color: "#e8eaee", background: "transparent", outlineColor: "currentColor", borderColor: "inherit", outline: "hsl(0 0% 100%)" }} />;',
    tokens: validTokens(),
    allowlist: [],
  });
  assert.equal(result.violations.length, 0);
});

test('palette guard rejects an allowlist entry with zero occurrences', () => {
  assert.throws(() => scanPaletteSource({
    relativePath: 'components/example.tsx',
    source: 'export const example = true;',
    tokens: validTokens(),
    allowlist: [{
      path: 'components/example.tsx',
      reason: 'Fixture sintetica.',
      occurrences: 0,
      fingerprint: paletteFingerprint([]),
    }],
  }), /voce di allowlist invalida per components\/example\.tsx: occurrences deve essere un intero positivo\. Correggi la voce o rimuovila\./);
});

test('palette guard respects only the exact allowlisted baseline', () => {
  const source = 'const example = <div className="text-amber-600" />;';
  const unlisted = scanPaletteSource({
    relativePath: 'components/example.tsx',
    source,
    tokens: validTokens(),
    allowlist: [],
  });
  const allowlist = [{
    path: 'components/example.tsx',
    reason: 'Fixture sintetica.',
    occurrences: 1,
    fingerprint: paletteFingerprint(unlisted.violations),
  }];
  assert.equal(scanPaletteSource({ relativePath: 'components/example.tsx', source, tokens: validTokens(), allowlist }).violations.length, 0);
  assert.equal(scanPaletteSource({
    relativePath: 'components/example.tsx',
    source: `${source}\nconst extra = <div className="text-amber-600" />;`,
    tokens: validTokens(),
    allowlist,
  }).violations.length, 2);
});

test('palette guard fails an over-provisioned stale allowlist entry', () => {
  const source = 'const example = <div className="text-amber-600" />;';
  const baseline = scanPaletteSource({ relativePath: 'components/example.tsx', source, tokens: validTokens(), allowlist: [] });
  const result = scanPaletteSource({
    relativePath: 'components/example.tsx',
    source,
    tokens: validTokens(),
    allowlist: [{
      path: 'components/example.tsx',
      reason: 'Fixture sintetica.',
      occurrences: 2,
      fingerprint: paletteFingerprint([...baseline.violations, ...baseline.violations]),
    }],
  });
  assert.equal(result.allowlistIssues.length, 1);
  assert.match(result.allowlistIssues[0].message, /voce di allowlist stale per components\/example\.tsx: dichiarate 2, trovate 1\. Aggiorna occurrences\+fingerprint o rimuovi la voce\./);
});

test('palette guard fails a stale allowlist fingerprint even with the declared count', () => {
  const source = 'const example = <div className="text-amber-600" />;';
  const result = scanPaletteSource({
    relativePath: 'components/example.tsx',
    source,
    tokens: validTokens(),
    allowlist: [{
      path: 'components/example.tsx',
      reason: 'Fixture sintetica.',
      occurrences: 1,
      fingerprint: paletteFingerprint([]),
    }],
  });
  assert.equal(result.allowlistIssues.length, 1);
  assert.match(result.allowlistIssues[0].message, /L'impronta non coincide con la baseline dichiarata\./);
});

test('palette guard fails an orphaned allowlist entry', () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'lume-palette-'));
  try {
    mkdirSync(path.join(rootDir, 'app'));
    mkdirSync(path.join(rootDir, 'components'));
    writeFileSync(path.join(rootDir, 'components', 'present.tsx'), 'export const present = true;');
    const result = scanPalette({
      rootDir,
      tokens: validTokens(),
      allowlist: [{
        path: 'components/missing.tsx',
        reason: 'Fixture sintetica.',
        occurrences: 1,
        fingerprint: paletteFingerprint([]),
      }],
    });
    assert.equal(result.allowlistIssues.length, 1);
    assert.match(result.allowlistIssues[0].message, /voce orfana di allowlist per components\/missing\.tsx/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('palette guard accepts an exact allowlist entry', () => {
  const source = 'const example = <div className="text-amber-600" />;';
  const baseline = scanPaletteSource({ relativePath: 'components/example.tsx', source, tokens: validTokens(), allowlist: [] });
  const result = scanPaletteSource({
    relativePath: 'components/example.tsx',
    source,
    tokens: validTokens(),
    allowlist: [{
      path: 'components/example.tsx',
      reason: 'Fixture sintetica.',
      occurrences: 1,
      fingerprint: paletteFingerprint(baseline.violations),
    }],
  });
  assert.equal(result.violations.length, 0);
  assert.equal(result.allowlistIssues.length, 0);
});

test('palette guard fails a regression beyond the declared allowlist entry', () => {
  const source = 'const example = <div className="text-amber-600" />;';
  const baseline = scanPaletteSource({ relativePath: 'components/example.tsx', source, tokens: validTokens(), allowlist: [] });
  const result = scanPaletteSource({
    relativePath: 'components/example.tsx',
    source: `${source}\nconst extra = <div className="text-amber-600" />;`,
    tokens: validTokens(),
    allowlist: [{
      path: 'components/example.tsx',
      reason: 'Fixture sintetica.',
      occurrences: 1,
      fingerprint: paletteFingerprint(baseline.violations),
    }],
  });
  assert.equal(result.violations.length, 2);
  assert.equal(result.allowlistIssues.length, 0);
});

const { scanTypeSource, scanTypeScale, scanSurfaceRadius, checkTailwindScale, checkRoleFamilies, TYPE_ALLOWLIST, TYPE_ROLES } = await import('./check-type-scale.mjs');

test('type scale: committed web sources use the bounded roles', () => {
  assert.deepEqual(scanTypeScale(), []);
});

test('type scale rejects legacy Tailwind sizes and weights even when utilities are unchanged', async () => {
  const { default: config } = await import('../tailwind.config.ts');
  const theme = structuredClone((config.default ?? config).theme);
  theme.fontSize.sm[0] = '0.875rem';
  theme.fontWeight.medium = '500';
  assert.deepEqual(checkTailwindScale({ theme }), ['text-sm: atteso 0.8125rem', 'font-medium: atteso 400']);
});

test('type scale rejects responsive utilities, CSS drift and inline styles', () => {
  for (const utility of ['font-bold', 'hover:font-extrabold', 'md:text-xl', 'text-[11px]', 'text-[1.1rem]', 'font-[550]', 'font-mono']) {
    assert.ok(scanTypeSource('components/example.tsx', `<span className="${utility}">Test</span>`).length, utility);
  }
  for (const declaration of ['font-size: 11px', 'font-size: .9rem', 'font-weight: 500', 'font: 600 14px system-ui', 'font-family: Georgia', '--type-body: 400 16px system-ui']) {
    assert.ok(scanTypeSource('components/example.module.css', `.example { ${declaration}; }`).length, declaration);
  }
  for (const style of ['fontSize: 11', "fontSize: '16px'", 'fontWeight: 550', "fontFamily: 'Georgia'"]) {
    assert.ok(scanTypeSource('components/example.tsx', `<span style={{ ${style} }}>Test</span>`).length, style);
  }
});

test('type scale keeps the serif voice out of clinical content', () => {
  assert.deepEqual(checkRoleFamilies(), []);
  assert.equal(checkRoleFamilies({ ...TYPE_ROLES, prose: '400 1.0625rem/1.5 var(--lume-font-voice)' }).length, 1);
  assert.equal(scanTypeSource('app/globals.css', '.x { --type-prose: 400 1.0625rem/1.5 var(--lume-font-voice); }').length, 1);
  for (const rule of ['.entry :global(.prose) { font: var(--type-page-title); }', '.soapField { font: var(--type-person); }',
    '.note { font-family: var(--lume-font-voice); }', '.diary { --reading: var(--font-voce), Georgia, serif; }', '.entry { font-family: Newsreader; }']) {
    assert.equal(scanTypeSource('components/example.module.css', rule).length, 1, rule);
  }
  assert.deepEqual(scanTypeSource('components/example.module.css', '.entry :global(.prose) { font: var(--type-prose); } .name { font: var(--type-person); } .x { font-family: var(--lume-font-sans, system-ui, sans-serif); }'), []);
});

test('surface radius rejects square corners on the surfaces the system rounds', () => {
  for (const rule of ['.patientBody :global([data-folder-pane]) { border-radius: 0; }', '.clinicalSection { border-radius: 0px; }',
    '.patientBody :global(#attenzione) { border-radius: 0 !important; }', '.recordTab { border-top-left-radius: 0; }',
    '.folderTray :global([data-folder-active="true"]) { border-radius: var(--lume-radius-card); }', '.x :global(.mf-popover) { border-radius: 0 0; }']) {
    assert.equal(scanSurfaceRadius('components/example.module.css', rule).length, 1, rule);
  }
  for (const rule of ['.patientBody :global([data-folder-pane]:not([data-folder-active="true"])) { border-radius: 0; }',
    ':global([data-record-tray="dati"]) .patientSummary { border-end-start-radius: 0; }', '.clinicalSection { border-radius: 14px; }',
    '.patientBody:not([data-folder-section="attenzione"]) :global(#attenzione) { border-radius: 0; }', '.row { border-radius: 0; }']) {
    assert.deepEqual(scanSurfaceRadius('components/example.module.css', rule), [], rule);
  }
});

test('type scale permits semantic colors, roles, rem controls and scoped hiding only', () => {
  assert.deepEqual(scanTypeSource('components/example.tsx', '<span className="type-person text-[color:var(--lume-ink)] font-semibold">Test</span>'), []);
  assert.deepEqual(scanTypeSource('components/example.module.css', '.example { font: var(--type-person); } .meta { font-size: 0.8125rem; font-weight: 600; }'), []);
  const allowed = TYPE_ALLOWLIST[0];
  assert.deepEqual(scanTypeSource(allowed.path, `${allowed.selector} { font-size: 0; }`), []);
  assert.equal(scanTypeSource(allowed.path, '.other { font-size: 0; }').length, 1);
  assert.equal(scanTypeSource('components/other.css', `${allowed.selector} { font-size: 0; }`).length, 1);
});

test('scrollbar thumb stays findable and quiet in Giorno and Grafite', () => {
  const thumbs = evaluateContract(validTokens()).checks.filter((c) => c.label.startsWith('scrollbar thumb'));
  assert.equal(thumbs.length, 12);
  for (const check of thumbs) assert.ok(check.pass, `${check.register} ${check.label}: ${check.ratio.toFixed(2)}:1`);
});

test('scrollbar thumb at full muted ink is rejected as too loud', () => {
  const loud = buildContract().map((c) => c.label.startsWith('scrollbar thumb') ? { ...c, textWeight: 1 } : c);
  const failed = evaluateContract(validTokens(), loud).checks.filter((c) => !c.pass);
  assert.ok(failed.length > 0);
  assert.ok(failed.every((c) => c.label.startsWith('scrollbar thumb') && c.ratio > SCROLLBAR_THUMB_RATIO.max));
});

test('scrollbar thumb as faint as the field rule is rejected as unfindable', () => {
  const faint = buildContract().map((c) => c.label.startsWith('scrollbar thumb') ? { ...c, textWeight: 0.36 } : c);
  const failed = evaluateContract(validTokens(), faint).checks.filter((c) => c.label.startsWith('scrollbar thumb'));
  assert.ok(failed.every((c) => !c.pass && c.ratio < SCROLLBAR_THUMB_RATIO.min));
});

test('scrollbar appearance has one definition in app/globals.css', () => {
  assert.deepEqual(verifyScrollbarSource(loadGlobalStyles(), loadScrollbarSources()), { strays: 0 });
});

test('a local scrollbar colour, webkit pseudo-element or width is rejected', () => {
  const globalCss = loadGlobalStyles();
  for (const source of [
    '.list { scrollbar-color: var(--lume-ink-muted) transparent; }',
    '.canvas::-webkit-scrollbar-thumb { background: var(--lume-ink); }',
    '.page { overflow: auto; scrollbar-width: thin; }',
    '<div className="[scrollbar-width:auto]" />',
  ]) {
    assert.throws(() => verifyScrollbarSource(globalCss, [{ relativePath: 'components/x.module.css', source }]),
      /scrollbar appearance belongs to app\/globals\.css only/);
  }
  assert.deepEqual(verifyScrollbarSource(globalCss, [{ relativePath: 'components/x.module.css',
    source: '.rail { overflow-x: auto; scrollbar-width: none; scrollbar-gutter: stable; }' }]), { strays: 0 });
});

test('global scrollbar definition must keep the measured weights', () => {
  const globalCss = loadGlobalStyles();
  assert.throws(() => verifyScrollbarSource(globalCss.replace('var(--lume-ink-muted) 72%, transparent', 'var(--lume-ink-muted) 100%, transparent'), []),
    /--lume-scrollbar-thumb must be/);
  assert.throws(() => verifyScrollbarSource(globalCss.replace('scrollbar-color: var(--lume-scrollbar-thumb) transparent;', ''), []),
    /one :root scrollbar-color/);
  assert.throws(() => verifyScrollbarSource(globalCss.replace(':where(*) { scrollbar-width: thin; }', ''), []),
    /scrollbar-width: thin/);
});
