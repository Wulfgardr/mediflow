#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { describeLauncherVersion, installedSlot, readLauncherVersion } from './launcher-helpers.mjs';
import { createChoiceServer } from './mediflow-launcher-page.mjs';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const headerVersion = html => html.match(/<span class="version" id="version" title="([^"]*)">(.*?)<\/span><\/div>/u)?.slice(1).map((part, index) => index ? part.replace(/<\/?span>/gu, '') : part);
const REVISION = '19ab32da93c0';
const clean = { version: '0.9.1', revision: REVISION, branch: 'main', worktreeHash: 'clean' };

test('the version label names version, short revision and origin for every checkout shape', () => {
    const cases = [
        [{ ...clean, branch: 'detached' }, 'a', '0.9.1 · 19ab32da9 · slot a'],
        [{ ...clean, branch: 'detached' }, 'b', '0.9.1 · 19ab32da9 · slot b'],
        [clean, null, '0.9.1 · 19ab32da9 · main'],
        [{ ...clean, branch: 'detached' }, null, '0.9.1 · 19ab32da9 · detached'],
        [{ ...clean, worktreeHash: '0123456789ab' }, null, '0.9.1 · 19ab32da9 · main · modifiche locali'],
        [{ ...clean, branch: 'detached', worktreeHash: '0123456789ab' }, 'a', '0.9.1 · 19ab32da9 · slot a · modifiche locali'],
        [{ ...clean, revision: 'unknown', branch: 'unknown' }, null, '0.9.1 · revisione non disponibile'],
    ];
    for (const [identity, slot, label] of cases) assert.equal(describeLauncherVersion(identity, slot).label, label);
    assert.deepEqual(describeLauncherVersion({ ...clean, worktreeHash: '0123456789ab' }),
        { label: '0.9.1 · 19ab32da9 · main · modifiche locali', version: '0.9.1', revision: REVISION, slot: null, branch: 'main', dirty: true });
    assert.deepEqual(describeLauncherVersion({ ...clean, revision: 'unknown', branch: 'unknown' }),
        { label: '0.9.1 · revisione non disponibile', version: '0.9.1', revision: null, slot: null, branch: null, dirty: false });
});

test('an install slot is claimed only by a/b copies whose receipt names the running revision', t => {
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-slot-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const name of ['a', 'b', 'c']) mkdirSync(path.join(root, name));
    const full = `${REVISION}8190bd4b5682e78c3aad79f483f2`;
    writeFileSync(path.join(root, 'a.json'), JSON.stringify({ revision: full }));
    writeFileSync(path.join(root, 'b.json'), JSON.stringify({ revision: '1f0383d0d768ce9d4d447df0fd407f1548d688cd' }));
    writeFileSync(path.join(root, 'c.json'), JSON.stringify({ revision: full }));
    assert.equal(installedSlot(path.join(root, 'a'), REVISION), 'a');
    assert.equal(installedSlot(path.join(root, 'b'), REVISION), null);
    assert.equal(installedSlot(path.join(root, 'c'), REVISION), null);
    assert.equal(installedSlot(path.join(root, 'a'), 'unknown'), null);
    writeFileSync(path.join(root, 'a.json'), 'non json');
    assert.equal(installedSlot(path.join(root, 'a'), REVISION), null);
    rmSync(path.join(root, 'a.json'));
    assert.equal(installedSlot(path.join(root, 'a'), REVISION), null);
});

function syntheticCheckout(directory) {
    mkdirSync(directory, { recursive: true });
    const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    git('init', '-q', '-b', 'main');
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ version: '0.9.1' }));
    git('add', 'package.json');
    git('-c', 'user.name=Sintetico', '-c', 'user.email=sintetico@example.invalid', 'commit', '-q', '-m', 'sintetico');
    return { git, head: git('rev-parse', 'HEAD') };
}

test('a real installed slot, a main checkout, a dirty worktree and a copy without Git read back their exact label', t => {
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-version-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const slot = syntheticCheckout(path.join(root, 'installata', 'a'));
    slot.git('checkout', '-q', '--detach');
    writeFileSync(path.join(root, 'installata', 'a.json'), JSON.stringify({ revision: slot.head }));
    assert.equal(readLauncherVersion(path.join(root, 'installata', 'a')).label, `0.9.1 · ${slot.head.slice(0, 9)} · slot a`);

    const checkout = syntheticCheckout(path.join(root, 'checkout'));
    assert.equal(readLauncherVersion(path.join(root, 'checkout')).label, `0.9.1 · ${checkout.head.slice(0, 9)} · main`);
    checkout.git('checkout', '-q', '--detach');
    assert.equal(readLauncherVersion(path.join(root, 'checkout')).label, `0.9.1 · ${checkout.head.slice(0, 9)} · detached`);
    checkout.git('checkout', '-q', 'main');
    writeFileSync(path.join(root, 'checkout', 'nota.txt'), 'modifica locale sintetica');
    assert.equal(readLauncherVersion(path.join(root, 'checkout')).label, `0.9.1 · ${checkout.head.slice(0, 9)} · main · modifiche locali`);

    mkdirSync(path.join(root, 'senza-git'));
    writeFileSync(path.join(root, 'senza-git', 'package.json'), JSON.stringify({ version: '0.9.1' }));
    assert.equal(readLauncherVersion(path.join(root, 'senza-git')).label, '0.9.1 · revisione non disponibile');
});

test('the launcher page header and /state carry the same exact version', async t => {
    const version = describeLauncherVersion({ ...clean, branch: 'detached' }, 'a');
    const state = { busy: false, step: 'scelta' };
    const page = await createChoiceServer({ root: repoRoot, state: () => state, choose() {}, install() {}, stop() {}, version });
    t.after(() => page.close());
    const html = await (await fetch(page.url)).text();
    assert.deepEqual(headerVersion(html), ['19ab32da93c0', '0.9.1 · 19ab32da9 · slot a']);
    assert.deepEqual(await (await fetch(new URL('state', page.url))).json(), { ...state, version });

    const bare = await createChoiceServer({ root: repoRoot, state: () => state, choose() {}, install() {}, stop() {} });
    t.after(() => bare.close());
    assert.doesNotMatch(await (await fetch(bare.url)).text(), /class="version"/u);
    assert.deepEqual(await (await fetch(new URL('state', bare.url))).json(), state);
});

test('the version label is escaped in the page', async t => {
    const version = describeLauncherVersion({ ...clean, branch: 'codex/<b>"x"' });
    const page = await createChoiceServer({ root: repoRoot, state: () => ({}), choose() {}, install() {}, stop() {}, version });
    t.after(() => page.close());
    const html = await (await fetch(page.url)).text();
    assert.equal(headerVersion(html)[1], '0.9.1 · 19ab32da9 · codex/&lt;b&gt;&quot;x&quot;');
    assert.doesNotMatch(html, /<b>"x"/u);
});
