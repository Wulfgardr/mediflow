import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { emissionPlan, emissionUnit } from './ai-preparation/emission-plan';
import { createContentPreparation } from './ai-preparation/preparation-core';
import { createGlinerRedactionRunner, decodeGlinerEntities, GLINER_REDACTION_REVISION, glinerSandboxProfile } from './gliner-redaction-runner';

test('converts Unicode code points, preserving exact source text and canonical types', () => {
    const text = '😀 Maria Rossi';
    const spans = decodeGlinerEntities(text, { person: [{ start: 2, end: 13, text: 'Maria Rossi', confidence: 0.9 }] });
    assert.deepEqual(spans, [{ type: 'person', start: 3, end: 14, text: 'Maria Rossi', confidence: 0.9 }]);
    assert.ok(Object.isFrozen(spans) && Object.isFrozen(spans[0]));
});

test('rejects unknown labels, invalid offsets, malformed confidence and excessive results', () => {
    const entity = { start: 0, end: 5, text: 'Maria', confidence: 0.9 };
    for (const input of [null, [], { unknown: [] }, { person: null }, { person: [{ ...entity, end: 6 }] },
        { person: [{ ...entity, text: 'altro' }] }, { person: [{ ...entity, confidence: Number.NaN }] },
        { person: [{ ...entity, start: 0.5 }] }, { person: Array(513).fill(entity) }]) {
        assert.throws(() => decodeGlinerEntities('Maria', input), /local_redaction_unavailable/);
    }
});

function workerConfiguration(body: string) {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mediflow-gliner-protocol-'));
    const workerPath = path.join(root, 'worker.py');
    writeFileSync(workerPath, `import sys,json,time,socket,signal\n${body}\n`);
    return { pythonExecutable: '/usr/bin/python3', workerPath, modelDirectory: root };
}

function fixture(body: string) {
    const configuration = workerConfiguration(body);
    const runner = createGlinerRedactionRunner(configuration);
    return { runner, async cleanup() { await runner.close(); rmSync(configuration.modelDirectory, { recursive: true, force: true }); } };
}

test('Mac runner handles sequential requests, rejects concurrent use and closes idempotently', { skip: process.platform !== 'darwin' }, async () => {
    const owned = fixture(`print(json.dumps({'ready':'${GLINER_REDACTION_REVISION}'}),flush=True)
for line in sys.stdin:
 request=json.loads(line)
 print(json.dumps({'id':request['id'],'entities':{}}),flush=True)`);
    try {
        const first = owned.runner.extract('Test sintetico');
        await assert.rejects(owned.runner.extract('Secondo'), /local_redaction_unavailable/);
        assert.deepEqual(await first, []);
        assert.deepEqual(await owned.runner.extract('Secondo'), []);
        await owned.runner.close(); await owned.runner.close();
        await assert.rejects(owned.runner.extract('Terzo'), /local_redaction_unavailable/);
    } finally { await owned.cleanup(); }
});

test('Mac runner denies network at OS level and keeps local protocol usable', { skip: process.platform !== 'darwin' }, async () => {
    const owned = fixture(`try:
 s=socket.socket()
 s.bind(('127.0.0.1',0))
 print(json.dumps({'error':'network_not_denied'}),flush=True)
except PermissionError:
 try:
  socket.socket().connect(('127.0.0.1',9))
  print(json.dumps({'error':'connect_not_denied'}),flush=True)
 except PermissionError:
  print(json.dumps({'ready':'${GLINER_REDACTION_REVISION}'}),flush=True)
request=json.loads(sys.stdin.readline())
print(json.dumps({'id':request['id'],'entities':{}}),flush=True)
time.sleep(1)`);
    try { assert.deepEqual(await owned.runner.extract('Sintetico'), []); }
    finally { await owned.cleanup(); }
});

test('Mac runner invalidates wrong greeting, correlation, extra frames, oversized output and unexpected exit', { skip: process.platform !== 'darwin' }, async () => {
    const greeting = `print(json.dumps({'ready':'${GLINER_REDACTION_REVISION}'}),flush=True)`;
    for (const body of [
        "print(json.dumps({'ready':'wrong'}),flush=True)",
        `print(json.dumps({'ready':'${GLINER_REDACTION_REVISION}','extra':1}),flush=True)\nfor line in sys.stdin:\n print(json.dumps({'id':json.loads(line)['id'],'entities':{}}),flush=True)`,
        `${greeting}\nsys.stdin.readline()\nprint(json.dumps({'id':999,'entities':{}}),flush=True)`,
        `${greeting}\nsys.stdin.readline()\nprint(json.dumps({'id':1,'entities':{}}) + '\\n{}',flush=True)\nsys.stdin.readline()`,
        `${greeting}\nsys.stdin.readline()\nprint('x'*300000,flush=True)`,
        `${greeting}\nsys.stdin.readline()`,
    ]) {
        const owned = fixture(body);
        try {
            await assert.rejects(owned.runner.extract('Sintetico'), /local_redaction_unavailable/);
            await assert.rejects(owned.runner.extract('Non riavviare'), /local_redaction_unavailable/);
        } finally { await owned.cleanup(); }
    }
});

test('Mac cancellation drains the child and never resumes that runner', { skip: process.platform !== 'darwin' }, async () => {
    const owned = fixture(`signal.signal(signal.SIGTERM,signal.SIG_IGN)\nprint(json.dumps({'ready':'${GLINER_REDACTION_REVISION}'}),flush=True)\ntime.sleep(60)`);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 200);
    try {
        await assert.rejects(owned.runner.extract('Sintetico', abort.signal), /local_redaction_unavailable/);
        await assert.rejects(owned.runner.extract('Non riavviare'), /local_redaction_unavailable/);
    } finally { clearTimeout(timer); await owned.cleanup(); }
});

test('canonical worker rejects a changed model before loading or inference', { skip: process.platform !== 'darwin' }, async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mediflow-gliner-artifact-'));
    writeFileSync(path.join(root, 'model.safetensors'), 'synthetic-wrong-weights');
    const runner = createGlinerRedactionRunner({ pythonExecutable: '/usr/bin/python3', workerPath: path.join(process.cwd(), 'scripts/gliner-redaction-worker.py'), modelDirectory: root });
    try { await assert.rejects(runner.extract('Sintetico'), /local_redaction_unavailable/); }
    finally { await runner.close(); rmSync(root, { recursive: true, force: true }); }
});

test('Mac runner reads its own script and model but denies an external file even through a model symlink', { skip: process.platform !== 'darwin' }, async t => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'mediflow-gliner-reads-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const model = path.join(root, 'model');
    const worker = path.join(root, 'worker.py');
    const sentinel = path.join(root, 'sentinel');
    mkdirSync(model);
    writeFileSync(path.join(model, 'config.json'), 'interno');
    writeFileSync(sentinel, 'esterno');
    symlinkSync(sentinel, path.join(model, 'link'));
    const modelDirectory = path.join(root, 'model alias');
    const workerPath = path.join(root, 'worker alias.py');
    symlinkSync(model, modelDirectory);
    symlinkSync(worker, workerPath);
    const system = '/usr/bin/python3';
    const alias = path.join(root, 'python alias');
    symlinkSync(system, alias);
    const physical = realpathSync(execFileSync('/usr/bin/xcrun', ['--find', 'python3'], { encoding: 'utf8' }).trim());
    const venv = path.join(root, 'synthetic venv');
    mkdirSync(path.join(venv, 'bin'), { recursive: true });
    const interpreter = existsSync('/opt/homebrew/bin/python3') ? realpathSync('/opt/homebrew/bin/python3') : physical;
    symlinkSync(interpreter, path.join(venv, 'bin', 'python'));
    writeFileSync(path.join(venv, 'pyvenv.cfg'), `home = ${path.dirname(interpreter)}\ninclude-system-site-packages = false\n`);
    symlinkSync(venv, path.join(root, 'active'));
    const virtual = path.join(root, 'active', 'bin', 'python');
    for (const [name, pythonExecutable] of Object.entries({ system, alias, physical, virtual })) {
        await t.test(name, async () => {
            writeFileSync(worker, `import hashlib, importlib.metadata, json, ssl, sys
from pathlib import Path
model = Path(sys.argv[1])
assert Path(sys.executable).read_bytes() and Path(__file__).read_bytes()
assert (sys.prefix != sys.base_prefix) == ${name === 'virtual' ? 'True' : 'False'}
print(json.dumps({'ready':'${GLINER_REDACTION_REVISION}'}), flush=True)
for target in [model/'config.json', Path(__file__).with_name('sentinel'), model/'link']:
 request = json.loads(sys.stdin.readline())
 try:
  text = target.read_text()
  entities = {'person': [{'start': 0, 'end': len(text), 'text': text, 'confidence': 1}]}
 except PermissionError:
  entities = {}
 print(json.dumps({'id': request['id'], 'entities': entities}), flush=True)
sys.stdin.readline()`);
            const start = spawnedPrivateDirectories.length;
            const runner = createGlinerRedactionRunner({ pythonExecutable, workerPath, modelDirectory });
            try {
                assert.deepEqual(await runner.extract('interno'), [{ type: 'person', start: 0, end: 7, text: 'interno', confidence: 1 }]);
                assert.deepEqual(await runner.extract('esterno'), []);
                assert.deepEqual(await runner.extract('esterno'), []);
            } finally {
                await runner.close();
                assert.equal(existsSync(onlyNewPrivateDirectory(start)), false);
            }
        });
    }
});

test('Mac runner starts in its private directory with absolute worker and model paths', { skip: process.platform !== 'darwin' }, async () => {
    const start = spawnedPrivateDirectories.length;
    const owned = fixture(`import os
assert os.getcwd() == os.environ['TMPDIR']
assert os.path.isabs(sys.argv[0]) and os.path.isabs(sys.argv[1])
print(json.dumps({'ready':'${GLINER_REDACTION_REVISION}'}), flush=True)
request = json.loads(sys.stdin.readline())
print(json.dumps({'id':request['id'], 'entities':{}}), flush=True)
sys.stdin.readline()`);
    try {
        assert.deepEqual(await owned.runner.extract('Sintetico'), []);
    } finally {
        await owned.cleanup();
        assert.equal(existsSync(onlyNewPrivateDirectory(start)), false);
    }
});

test('Mac runner fails closed and cleans its private directory when the interpreter is missing', { skip: process.platform !== 'darwin' }, async t => {
    const config = workerConfiguration('raise RuntimeError()');
    t.after(() => rmSync(config.modelDirectory, { recursive: true, force: true }));
    const start = spawnedPrivateDirectories.length;
    const runner = createGlinerRedactionRunner({ ...config, pythonExecutable: path.join(config.modelDirectory, 'absent') });
    try {
        await assert.rejects(runner.extract('Sintetico'), { message: 'local_redaction_unavailable' });
        await assert.rejects(runner.extract('Ripetizione'), { message: 'local_redaction_unavailable' });
        assert.equal(existsSync(onlyNewPrivateDirectory(start)), false);
    } finally { await runner.close(); }
});

test('Mac runner denies file writes and launching other programs under its Seatbelt profile', { skip: process.platform !== 'darwin' }, async () => {
    const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'mediflow-gliner-escape-')));
    const marker = path.join(scratch, 'written.txt');
    const profile = glinerSandboxProfile('/usr/bin/python3', scratch);
    assert.match(profile, /\(deny process-exec\)/u);
    assert.match(profile, /\(deny lsopen\)/u);
    assert.match(profile, /\(deny appleevent-send\)/u);
    const owned = fixture(`import os, subprocess
denied = 0
try:
 open(${JSON.stringify(marker)}, 'w').write('x')
except PermissionError:
 denied += 1
for cmd in [['/usr/bin/open', '--help'], ['/bin/sh', '-c', 'exit 0']]:
 try:
  subprocess.run(cmd)
 except PermissionError:
  denied += 1
if denied == 3:
 print(json.dumps({'ready':'${GLINER_REDACTION_REVISION}'}), flush=True)
else:
 print(json.dumps({'error':'not_denied', 'denied': denied}), flush=True)
request = json.loads(sys.stdin.readline())
print(json.dumps({'id': request['id'], 'entities': {}}), flush=True)`);
    try {
        assert.deepEqual(await owned.runner.extract('Sintetico'), []);
        assert.equal(existsSync(marker), false);
    } finally {
        await owned.cleanup();
        rmSync(scratch, { recursive: true, force: true });
    }
});

test('generated profile grants exactly one write exception, to the worker private directory', () => {
    const privateDirectory = path.join(realpathSync(os.tmpdir()), 'mediflow-gliner-synthetic');
    const profile = glinerSandboxProfile('/opt/synthetic/bin/python3', privateDirectory);
    const writeRules = [...profile.matchAll(/\((allow|deny) file-write\*([^)]*\))?\)/gu)].map(match => match[0]);
    assert.deepEqual(writeRules, ['(deny file-write*)', '(allow file-write* (literal "/dev/null"))', `(allow file-write* (subpath ${JSON.stringify(privateDirectory)}))`]);
    assert.ok(profile.indexOf('(deny file-write*)') < profile.indexOf('(allow file-write* (subpath'));
    for (const forbidden of [os.homedir(), process.env.MEDIFLOW_DATA_DIR, '/private/var/folders', '/tmp'].filter(Boolean)) {
        assert.ok(!profile.includes(`(subpath ${JSON.stringify(forbidden)})`), forbidden);
    }
    assert.match(profile, /\(deny network\*\)/u);
    assert.match(profile, /\(deny process-fork\)/u);
    assert.throws(() => glinerSandboxProfile('/opt/synthetic/bin/python3', privateDirectory, '/synthetic/worker.py', '/'), /local_redaction_unavailable/);
    for (const invalid of ['relative/dir', '/', '/tmp/a"b', '/tmp/a\\b', '/tmp/a\nb']) {
        assert.throws(() => glinerSandboxProfile('/opt/synthetic/bin/python3', invalid), /local_redaction_unavailable/);
    }
});

const childProcess = createRequire(import.meta.url)('node:child_process') as { spawn: (...args: unknown[]) => unknown };
const spawnedPrivateDirectories: string[] = [];
const originalSpawn = childProcess.spawn;
childProcess.spawn = (...args: unknown[]) => {
    const env = (args[2] as { env?: Record<string, string> } | undefined)?.env;
    if (args[0] === '/usr/bin/sandbox-exec' && env?.TMPDIR) spawnedPrivateDirectories.push(env.TMPDIR);
    return Reflect.apply(originalSpawn, childProcess, args);
};
syncBuiltinESMExports();

function onlyNewPrivateDirectory(start: number) {
    const started = spawnedPrivateDirectories.slice(start);
    assert.equal(started.length, 1);
    const [directory] = started;
    assert.ok(directory);
    assert.equal(path.dirname(directory), realpathSync(os.tmpdir()));
    assert.match(path.basename(directory), /^mediflow-gliner-/u);
    return directory;
}

function workerWithReadOnlyFiles(t: TestContext) {
    const start = spawnedPrivateDirectories.length;
    const configuration = workerConfiguration(`import os
locked = os.path.join(os.environ['TMPDIR'], 'locked')
os.mkdir(locked)
with open(os.path.join(locked, 'fixture'), 'w') as handle:
 handle.write('synthetic')
os.chmod(locked, 0o500)
print(json.dumps({'ready':'${GLINER_REDACTION_REVISION}'}), flush=True)
for line in sys.stdin:
 print(json.dumps({'id':json.loads(line)['id'], 'entities':{}}), flush=True)`);
    t.after(() => {
        const directory = spawnedPrivateDirectories[start];
        if (directory) {
            const locked = path.join(directory, 'locked');
            if (existsSync(locked)) chmodSync(locked, 0o700);
            rmSync(directory, { recursive: true, force: true });
        }
        rmSync(configuration.modelDirectory, { recursive: true, force: true });
    });
    return { configuration, directory: () => onlyNewPrivateDirectory(start) };
}

const requiresMacFilePermissions = { skip: process.platform !== 'darwin' || process.getuid?.() === 0 };

test('Mac runner rejects unconfirmed cleanup and retries after permissions are restored', requiresMacFilePermissions, async t => {
    const worker = workerWithReadOnlyFiles(t);
    const runner = createGlinerRedactionRunner(worker.configuration);
    t.after(() => runner.close());
    assert.deepEqual(await runner.extract('Sintetico'), []);
    const directory = worker.directory();
    const first = runner.close();
    assert.equal(runner.close(), first);
    await assert.rejects(first, { message: 'local_redaction_cleanup_unconfirmed' });
    assert.ok(existsSync(path.join(directory, 'locked', 'fixture')));
    await assert.rejects(runner.close(), { message: 'local_redaction_cleanup_unconfirmed' });
    chmodSync(path.join(directory, 'locked'), 0o700);
    await runner.close();
    assert.equal(existsSync(directory), false);
    await assert.rejects(runner.extract('Sintetico'), { message: 'local_redaction_unavailable' });
});

test('Mac preparation rejects its result and reports unconfirmed cleanup to the caller', requiresMacFilePermissions, async t => {
    const worker = workerWithReadOnlyFiles(t);
    const job = createContentPreparation(emissionPlan([emissionUnit('Sintetico')]), worker.configuration, text => ({ text }));
    await assert.rejects(job.ready, { message: 'ai_preparation_invalid' });
    assert.ok(existsSync(path.join(worker.directory(), 'locked', 'fixture')));
    await assert.rejects(job.close(), { message: 'ai_preparation_cleanup_unconfirmed' });
});

test('Mac worker writes only into its private 0700 TMPDIR, removed when the runner closes', { skip: process.platform !== 'darwin' }, async () => {
    const start = spawnedPrivateDirectories.length;
    const home = path.join(os.homedir(), `mediflow-gliner-denied-${process.pid}.txt`);
    const owned = fixture(`import os, stat, tempfile
private = os.environ['TMPDIR']
mode = stat.S_IMODE(os.stat(private).st_mode)
with tempfile.NamedTemporaryFile(dir=None) as handle:
 handle.write(b'x')
 inside = os.path.dirname(handle.name) == os.path.realpath(private)
denied = 0
for target in [${JSON.stringify(home)}, os.path.join(os.path.dirname(os.path.abspath(sys.argv[0])), 'written.txt'), os.path.join(os.path.dirname(private), 'outside.txt')]:
 try:
  open(target, 'w').write('x')
 except PermissionError:
  denied += 1
if inside and mode == 0o700 and denied == 3 and tempfile.gettempdir() == os.path.realpath(private):
 print(json.dumps({'ready':'${GLINER_REDACTION_REVISION}'}), flush=True)
else:
 print(json.dumps({'error':'not_confined', 'mode': mode, 'denied': denied}), flush=True)
request = json.loads(sys.stdin.readline())
print(json.dumps({'id': request['id'], 'entities': {}}), flush=True)
sys.stdin.readline()`);
    try {
        assert.deepEqual(await owned.runner.extract('Sintetico'), []);
        const directory = onlyNewPrivateDirectory(start);
        assert.equal(statSync(directory).mode & 0o777, 0o700);
        await owned.runner.close();
        assert.equal(existsSync(directory), false);
        assert.equal(existsSync(home), false);
    } finally { await owned.cleanup(); rmSync(home, { force: true }); }
});

test('Mac private directory is removed when the worker dies from a signal', { skip: process.platform !== 'darwin' }, async () => {
    const start = spawnedPrivateDirectories.length;
    const owned = fixture(`import os
open(os.path.join(os.environ['TMPDIR'], 'partial'), 'w').write('x')
print(json.dumps({'ready':'${GLINER_REDACTION_REVISION}'}), flush=True)
sys.stdin.readline()
os.kill(os.getpid(), signal.SIGKILL)`);
    try {
        await assert.rejects(owned.runner.extract('Sintetico'), /local_redaction_unavailable/);
        assert.equal(existsSync(onlyNewPrivateDirectory(start)), false);
    } finally { await owned.cleanup(); }
});
