/* @Codex */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { assertDurableDirectory } from './sqlite-durability.mjs';

const DEFAULT_TIMEOUT_MS = 5000;
const SUFFIX = '.maintenance-admission';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ROOT_NAMES = new Set(['protocol.json', 'leases', 'gate', 'intent.json']);
const retiredGate = name => name.startsWith('gate-retired-') && UUID.test(name.slice('gate-retired-'.length));

const participantMessages = new Map([
  ['drain_timeout', 'La connessione registrata indica un processo ancora attivo. Chiudi MediFlow e riprova.'],
  ['unverified_participant', 'Impossibile verificare il processo registrato per l’archivio. Conserva la cartella dati e chiedi assistenza.'],
]);

export class SqliteMaintenanceHoldError extends Error {
  constructor(reason = 'unverified_state') {
    const participantMessage = participantMessages.get(reason);
    super(`SQLITE_MAINTENANCE_HOLD: ${reason}${participantMessage ? ' ' + participantMessage : ''}`);
    this.participantMessage = participantMessage;
    this.name = 'SqliteMaintenanceHoldError';
    this.code = 'SQLITE_MAINTENANCE_HOLD';
    this.reason = reason;
  }
}

class GateBusy extends SqliteMaintenanceHoldError {
  constructor() { super('admission_busy'); }
}

function hold(reason) { throw new SqliteMaintenanceHoldError(reason); }
function stat(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function directory(file) {
  const info = stat(file);
  if (!info?.isDirectory() || info.isSymbolicLink()) hold('invalid_directory');
}
function regular(file) {
  const info = stat(file);
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)) hold('invalid_file');
  return info !== null;
}
function syncDirectory(dir) {
  // FlushFileBuffers requires write access; unsupported flushes still throw.
  const fd = fs.openSync(dir, process.platform === 'win32' ? 'r+' : 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function writeRecord(file, value) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  syncDirectory(path.dirname(file));
}
function readRecord(file) {
  if (!regular(file)) hold('missing_record');
  if (fs.statSync(file).size > 4096) hold('invalid_record');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function same(actual, expected) {
  return actual !== null && typeof actual === 'object' && !Array.isArray(actual)
    && Object.keys(actual).sort().join(',') === Object.keys(expected).sort().join(',')
    && Object.entries(expected).every(([key, value]) => actual[key] === value);
}
function context(file) {
  // better-sqlite3 trims the whole filename before native open. Reject any
  // such spelling BEFORE filesystem checks or deriving a separate lease key.
  if (typeof file !== 'string' || !file || file === ':memory:' || file.trim() !== file) hold('invalid_target');
  const parent = path.dirname(path.resolve(file));
  directory(parent);
  assertDurableDirectory(parent);
  const target = path.join(fs.realpathSync(parent), path.basename(file));
  if (target.trim() !== target) hold('invalid_target');
  regular(target);
  return { target, root: target + SUFFIX };
}
function layout(ctx) {
  let created = false;
  try { fs.mkdirSync(ctx.root, { mode: 0o700 }); created = true; }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (created) {
    fs.mkdirSync(path.join(ctx.root, 'leases'), { mode: 0o700 });
    writeRecord(path.join(ctx.root, 'protocol.json'), { version: 1, target: ctx.target });
    syncDirectory(path.dirname(ctx.root));
  }
  directory(ctx.root);
  // A concurrent creator may be between mkdir and durable protocol publication.
  // Retry boundedly; an interrupted/incomplete layout remains HOLD, never admitted.
  if (!stat(path.join(ctx.root, 'leases')) || !stat(path.join(ctx.root, 'protocol.json'))
    || stat(path.join(ctx.root, 'protocol.json'))?.size === 0) throw new GateBusy();
  directory(path.join(ctx.root, 'leases'));
  for (const name of fs.readdirSync(ctx.root)) {
    if (ROOT_NAMES.has(name)) continue;
    if (!retiredGate(name)) hold('unknown_artifact');
    const owner = gateOwner(ctx, path.join(ctx.root, name));
    if (name !== `gate-retired-${owner.id}`) hold('invalid_retired_gate');
  }
  if (!same(readRecord(path.join(ctx.root, 'protocol.json')), { version: 1, target: ctx.target })) hold('protocol_mismatch');
  const activeGate = stat(path.join(ctx.root, 'gate'));
  if (activeGate && (!activeGate.isDirectory() || activeGate.isSymbolicLink())) hold('invalid_directory');
  regular(path.join(ctx.root, 'intent.json'));
}
function gateOwner(ctx, dir) {
  directory(dir);
  if (fs.readdirSync(dir).join(',') !== 'owner.json') hold('invalid_gate_owner');
  const owner = readRecord(path.join(dir, 'owner.json'));
  if (!UUID.test(owner?.id) || !Number.isSafeInteger(owner?.pid) || owner.pid < 1 || owner.pid > 2147483647
    || !same(owner, { version: 1, id: owner.id, target: ctx.target, pid: owner.pid })) hold('invalid_gate_owner');
  return owner;
}
function retiredDirectory(ctx) {
  const dir = ctx.target + '.maintenance-retired';
  try { fs.mkdirSync(dir, { mode: 0o700 }); syncDirectory(path.dirname(dir)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  directory(dir);
  return dir;
}
function retireTerminatedGate(ctx, dir) {
  let owner;
  // A live creator may still be publishing its marker. Ambiguous records keep HOLD.
  try { owner = gateOwner(ctx, dir); } catch { return false; }
  if (pidState(owner.pid) !== 'absent') return false;
  const into = retiredDirectory(ctx);
  const retired = path.join(into, `gate-${owner.id}`);
  try { fs.renameSync(dir, retired); }
  catch (error) {
    if (['ENOENT', 'EEXIST', 'ENOTEMPTY'].includes(error.code)) return false;
    // Windows reports an existing nonempty destination directory as EPERM.
    if (error.code === 'EPERM' && stat(retired)?.isDirectory()) return false;
    throw error;
  }
  syncDirectory(into);
  syncDirectory(ctx.root);
  return true;
}
function pidState(pid) {
  try { process.kill(pid, 0); return 'present'; }
  catch (error) { return error.code === 'ESRCH' ? 'absent' : 'unknown'; }
}
function relocateRetiredGates(ctx) {
  const names = fs.readdirSync(ctx.root).filter(retiredGate);
  if (names.length === 0) return;
  let into;
  try { into = retiredDirectory(ctx); } catch { return; }
  let moved = false;
  for (const name of names) {
    try {
      const owner = gateOwner(ctx, path.join(ctx.root, name));
      const destination = path.join(into, `gate-${owner.id}`);
      if (pidState(owner.pid) !== 'absent' || stat(destination)) continue;
      fs.renameSync(path.join(ctx.root, name), destination);
      moved = true;
    } catch { continue; }
  }
  if (!moved) return;
  try { syncDirectory(into); syncDirectory(ctx.root); }
  catch { return; }
}
function gate(ctx, operation) {
  layout(ctx);
  const dir = path.join(ctx.root, 'gate');
  try { fs.mkdirSync(dir, { mode: 0o700 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!retireTerminatedGate(ctx, dir)) throw new GateBusy();
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (retry) { if (retry.code === 'EEXIST') throw new GateBusy(); throw retry; }
  }
  const marker = { version: 1, id: randomUUID(), target: ctx.target, pid: process.pid };
  // Incomplete markers stay HOLD; only a complete marker with ESRCH can retire.
  writeRecord(path.join(dir, 'owner.json'), marker);
  try {
    relocateRetiredGates(ctx);
    return operation();
  }
  finally {
    directory(dir);
    if (fs.readdirSync(dir).join(',') !== 'owner.json'
      || !same(readRecord(path.join(dir, 'owner.json')), marker)) hold('gate_ownership_lost');
    fs.unlinkSync(path.join(dir, 'owner.json'));
    fs.rmdirSync(dir);
    syncDirectory(ctx.root);
  }
}
function waitGateSync(ctx, operation) {
  // Match the bounded SQLite busy timeout under concurrent startup/fsync load.
  const deadline = performance.now() + DEFAULT_TIMEOUT_MS;
  const waiter = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { return gate(ctx, operation); }
    catch (error) {
      if (!(error instanceof GateBusy) || performance.now() >= deadline) throw error;
      Atomics.wait(waiter, 0, 0, 10);
    }
  }
}

function validRole(role) {
  return typeof role === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(role);
}
function assertRecord(record, ctx, id, role) {
  if (!record || record.version !== 1 || record.target !== ctx.target || record.id !== id
    || typeof id !== 'string' || !UUID.test(id) || !Number.isSafeInteger(record.pid) || record.pid < 1 || record.pid > 2147483647
    || !validRole(record.role)
    || (role !== undefined && record.role !== role)
    || Object.keys(record).sort().join(',') !== 'id,pid,role,target,version') hold('invalid_participant');
}
function terminatedIntent(ctx, owner) {
  if (owner === undefined) hold('startup_not_drained');
  let record;
  try {
    record = readRecord(path.join(ctx.root, 'intent.json'));
    assertRecord(record, ctx, record?.id);
  } catch { hold('startup_not_drained'); }
  if (record.role === 'maintenance' ? record.pid !== owner
    : record.role !== 'swap-recovery' || (record.pid !== process.pid && pidState(record.pid) !== 'absent')) hold('startup_not_drained');
  return record;
}
function retireIntent(ctx, record) {
  const dir = retiredDirectory(ctx);
  const retired = path.join(dir, `intent-${record.id}.json`);
  if (stat(retired)) hold('startup_not_drained');
  fs.renameSync(path.join(ctx.root, 'intent.json'), retired);
  syncDirectory(dir);
  syncDirectory(ctx.root);
}
function leases(ctx) {
  return fs.readdirSync(path.join(ctx.root, 'leases')).map(name => {
    if (!name.endsWith('.json')) hold('unknown_participant');
    const id = name.slice(0, -5);
    const record = readRecord(path.join(ctx.root, 'leases', name));
    assertRecord(record, ctx, id);
    return record;
  });
}
function maintenanceLeases(ctx) {
  try { return leases(ctx); }
  catch { hold('unverified_participant'); }
}
function retireTerminatedLeases(ctx, records) {
  const dir = path.join(ctx.root, 'leases');
  let blocker, removed = false;
  for (const record of records) {
    const state = pidState(record.pid);
    if (state === 'absent') {
      fs.unlinkSync(path.join(dir, record.id + '.json'));
      removed = true;
    } else if (state === 'unknown') {
      blocker = 'unverified_participant';
    } else {
      blocker ??= 'drain_timeout';
    }
  }
  if (removed) syncDirectory(dir);
  return blocker;
}
function noRecoveryArtifacts(ctx) {
  const base = path.basename(ctx.target);
  if (fs.readdirSync(path.dirname(ctx.target)).some(name => name === base + '.swap-recovery'
    || name.startsWith(base + '.old-') || name.startsWith(base + '.repair-tmp'))) hold('swap_recovery_pending');
}
function normalize(error) {
  return error instanceof SqliteMaintenanceHoldError ? error : new SqliteMaintenanceHoldError('unverified_state');
}
function timeout(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 60_000) hold('invalid_deadline');
  return performance.now() + value;
}
async function waitGate(ctx, deadline, operation) {
  for (;;) {
    try { return gate(ctx, operation); }
    catch (error) {
      if (!(error instanceof GateBusy) || performance.now() >= deadline) throw error;
      await delay(Math.min(10, Math.max(1, deadline - performance.now())));
    }
  }
}

export function openAdmittedSqlite(file, { role = 'participant', sqliteOptions = {} } = {}) {
  let ctx, record;
  try {
    if (!validRole(role)) hold('invalid_role');
    ctx = context(file);
    record = { version: 1, target: ctx.target, id: randomUUID(), role, pid: process.pid };
    waitGateSync(ctx, () => {
      leases(ctx);
      if (regular(path.join(ctx.root, 'intent.json'))) hold('maintenance_pending');
      noRecoveryArtifacts(ctx);
      writeRecord(path.join(ctx.root, 'leases', record.id + '.json'), record);
    });
  } catch (error) { throw normalize(error); }

  let db;
  try { db = new Database(ctx.target, sqliteOptions); }
  catch (error) {
    throw normalize(error);
  }
  let released = false;
  return Object.freeze({
    database: db,
    closeSync() {
      if (released) return;
      try {
        if (db.open) db.close();
        if (db.open) hold('native_close_incomplete');
        waitGateSync(ctx, () => {
          const file = path.join(ctx.root, 'leases', record.id + '.json');
          if (!same(readRecord(file), record)) hold('lease_ownership_lost');
          fs.unlinkSync(file);
          syncDirectory(path.dirname(file));
        });
        released = true;
      } catch (error) { throw normalize(error); }
    },
    async close({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
      if (released) return;
      try {
        assertDurableDirectory(path.dirname(ctx.target));
        const deadline = timeout(timeoutMs);
        if (db.open) db.close();
        if (db.open) hold('native_close_incomplete');
        await waitGate(ctx, deadline, () => {
          const file = path.join(ctx.root, 'leases', record.id + '.json');
          if (!same(readRecord(file), record)) hold('lease_ownership_lost');
          fs.unlinkSync(file);
          syncDirectory(path.dirname(file));
        });
        released = true;
      } catch (error) { throw normalize(error); }
    },
  });
}

/**
 * Orders intent before new admissions and waits for registered handles to close.
 * The callback belongs to an already-drained lifecycle owner, NOT a Web route.
 * A callback failure/crash preserves intent; its effects cannot be guessed away.
 */
export async function runWithSqliteMaintenance(file, { timeoutMs = DEFAULT_TIMEOUT_MS, drain, preflight } = {}, operation) {
  let ctx, intent, started = false, published = false;
  try {
    if (typeof operation !== 'function') hold('invalid_operation');
    ctx = context(file);
    // The drain budget starts after the read-only storage qualification.
    const deadline = timeout(timeoutMs);
    intent = { version: 1, target: ctx.target, id: randomUUID(), role: 'maintenance', pid: process.pid };
    await waitGate(ctx, deadline, () => {
      if (regular(path.join(ctx.root, 'intent.json'))) hold('maintenance_pending');
      const records = maintenanceLeases(ctx);
      writeRecord(path.join(ctx.root, 'intent.json'), intent);
      published = true;
      retireTerminatedLeases(ctx, records);
    });
    if (drain) {
      started = true; // Drain can close a runtime before it returns or fails.
      await drain();
    }
    for (;;) {
      const expired = performance.now() >= deadline;
      if (fs.readdirSync(path.join(ctx.root, 'leases')).length === 0 || expired) {
        const blocker = await waitGate(ctx, deadline, () => {
          if (!same(readRecord(path.join(ctx.root, 'intent.json')), intent)) hold('intent_ownership_lost');
          return retireTerminatedLeases(ctx, maintenanceLeases(ctx));
        });
        if (!blocker) break;
        if (expired) hold(blocker);
      }
      await delay(Math.min(10, Math.max(1, deadline - performance.now())));
    }
    if (preflight && !started) await preflight();
    started = true;
    const result = await operation();
    await waitGate(ctx, timeout(DEFAULT_TIMEOUT_MS), () => {
      if (!same(readRecord(path.join(ctx.root, 'intent.json')), intent) || leases(ctx).length !== 0) hold('intent_ownership_lost');
      fs.unlinkSync(path.join(ctx.root, 'intent.json'));
      syncDirectory(ctx.root);
    });
    return result;
  } catch (error) {
    if (published && !started) {
      try {
        await waitGate(ctx, timeout(DEFAULT_TIMEOUT_MS), () => {
          if (!same(readRecord(path.join(ctx.root, 'intent.json')), intent)) hold('intent_ownership_lost');
          fs.unlinkSync(path.join(ctx.root, 'intent.json'));
          syncDirectory(ctx.root);
        });
      } catch { /* Uncertain ownership/durability remains HOLD. */ }
    }
    throw normalize(error);
  }
}

export function hasOnlyRetiredMaintenanceEvidence(file) {
  try {
    const ctx = context(file);
    const dir = ctx.target + '.maintenance-retired';
    directory(dir);
    return fs.readdirSync(dir).every(name => {
      const gateId = name.startsWith('gate-') ? name.slice('gate-'.length) : '';
      if (UUID.test(gateId)) return gateOwner(ctx, path.join(dir, name)).id === gateId;
      const intentId = name.startsWith('intent-') && name.endsWith('.json') ? name.slice('intent-'.length, -'.json'.length) : '';
      if (!UUID.test(intentId)) return false;
      const record = readRecord(path.join(dir, name));
      assertRecord(record, ctx, intentId);
      return ['maintenance', 'swap-recovery'].includes(record.role);
    });
  } catch { return false; }
}

/** Startup-only exclusive cut: no waiting and no inference from participant PIDs. */
export function runWithSqliteMaintenanceSync(file, operation, { terminatedIntentOwner, afterIntentRelease } = {}) {
  let ctx, intent, started = false;
  try {
    ctx = context(file);
    intent = { version: 1, target: ctx.target, id: randomUUID(),
      role: terminatedIntentOwner === undefined ? 'maintenance' : 'swap-recovery', pid: process.pid };
    gate(ctx, () => {
      const stale = regular(path.join(ctx.root, 'intent.json')) ? terminatedIntent(ctx, terminatedIntentOwner) : null;
      if (leases(ctx).length !== 0) hold('startup_not_drained');
      if (stale) retireIntent(ctx, stale);
      writeRecord(path.join(ctx.root, 'intent.json'), intent);
    });
    started = true;
    const result = operation();
    if (result && typeof result.then === 'function') hold('startup_must_be_synchronous');
    waitGateSync(ctx, () => {
      if (!same(readRecord(path.join(ctx.root, 'intent.json')), intent) || leases(ctx).length !== 0) hold('intent_ownership_lost');
      fs.unlinkSync(path.join(ctx.root, 'intent.json'));
      syncDirectory(ctx.root);
      afterIntentRelease?.(result);
    });
    return result;
  } catch (error) {
    // Once entered, a failing startup may have changed bytes: retain its intent.
    if (started) throw error;
    throw normalize(error);
  }
}
