import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { emissionPlan, emissionUnit } from './ai-preparation/emission-plan';
import { createContentPreparation, readPreparedContent } from './ai-preparation/preparation-core';
import { createGlinerRedactionRunner, createWarmGlinerPool, decodeGlinerEntities, GLINER_REDACTION_REVISION, glinerSandboxProfile } from './gliner-redaction-runner';

test('converts Unicode code points, preserving exact source text and canonical types', () => {
    const text = '😀 Xdema Zcase';
    const spans = decodeGlinerEntities(text, { person: [{ start: 2, end: 13, text: 'Xdema Zcase', confidence: 0.9 }] });
    assert.deepEqual(spans, [{ type: 'person', start: 3, end: 14, text: 'Xdema Zcase', confidence: 0.9 }]);
    assert.ok(Object.isFrozen(spans) && Object.isFrozen(spans[0]));
});

test('rejects unknown labels, invalid offsets, malformed confidence and excessive results', () => {
    const entity = { start: 0, end: 5, text: 'Xdema', confidence: 0.9 };
    for (const input of [null, [], { unknown: [] }, { person: null }, { person: [{ ...entity, end: 6 }] },
        { person: [{ ...entity, text: 'altro' }] }, { person: [{ ...entity, confidence: Number.NaN }] },
        { person: [{ ...entity, start: 0.5 }] }, { person: Array(513).fill(entity) }]) {
        assert.throws(() => decodeGlinerEntities('Xdema', input), /local_redaction_unavailable/);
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

const onMac = { skip: process.platform !== 'darwin' };
const unavailable = { message: 'local_redaction_unavailable' };
const SEPARATOR = '\n\u241e\n';

function recordingWorker(t: TestContext, reply = '') {
    const configuration = workerConfiguration(`import os, re
print(json.dumps({'ready':'${GLINER_REDACTION_REVISION}'}), flush=True)
for line in sys.stdin:
 request = json.loads(line)
 text = request['text']
 with open(os.path.join(os.environ['TMPDIR'], 'log'), 'a') as log:
  log.write(json.dumps({'pid': os.getpid(), 'text': text}) + '\\n')
 if 'BLOCCA' in text:
  time.sleep(60)
 if 'ERRORE' in text:
  sys.exit(1)
 people = [{'start': m.start(), 'end': m.end(), 'text': m.group(), 'confidence': min(1, 0.5 + request['id'] / 100)} for m in re.finditer('Xdema Zcase|\u{1f600}Qvart|Yteno|[0-9]{15}', text)]
 ${reply}
 print(json.dumps({'id': request['id'], 'entities': {'person': people}}), flush=True)`);
    t.after(() => rmSync(configuration.modelDirectory, { recursive: true, force: true }));
    const first = spawnedPrivateDirectories.length;
    const directories = () => spawnedPrivateDirectories.slice(first);
    const requests = (directory = directories().at(-1) ?? '') => {
        const log = path.join(directory, 'log');
        const lines = existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(0, -1) : [];
        return lines.map((line): { pid: number; text: string } => JSON.parse(line));
    };
    return { configuration, directories, requests };
}

function warmPool(t: TestContext, options?: Parameters<typeof createWarmGlinerPool>[0]) {
    const pool = createWarmGlinerPool(options);
    t.after(() => pool.closeAll());
    return pool;
}

async function until(condition: () => boolean) {
    const deadline = Date.now() + 10_000;
    while (!condition()) {
        assert.ok(Date.now() < deadline, 'condition not reached');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

function found(text: string, value: string) {
    return [...text.matchAll(new RegExp(value, 'gu'))].map(match => [match.index, match.index + value.length, value]);
}

async function windowed(t: TestContext, text: string) {
    const worker = recordingWorker(t);
    const runner = createGlinerRedactionRunner(worker.configuration);
    t.after(() => runner.close());
    try {
        const spans = await runner.extract(text);
        for (const span of spans) assert.equal(text.slice(span.start, span.end), span.text);
        const windows = worker.requests().map(request => request.text);
        for (const window of windows) assert.ok(window.isWellFormed() && text.includes(window));
        return { spans, windows, offsets: spans.map(span => [span.start, span.end, span.text]) };
    } finally { await runner.close(); }
}

test('Mac runner keeps texts up to 1800 characters in one request and splits longer ones', onMac, async t => {
    for (const length of [1_800, 1_801, 4_000, 12_000]) {
        const text = 'parola '.repeat(2_000).slice(0, length - 11) + 'Xdema Zcase';
        const { windows, offsets } = await windowed(t, text);
        assert.deepEqual(offsets, found(text, 'Xdema Zcase'));
        if (length === 1_800) assert.deepEqual(windows, [text]);
        else assert.ok(windows.length > 1 && windows.every(window => window.length <= 1_500));
    }
});

test('Mac runner finds an identifier whole at every position around a window boundary', onMac, async t => {
    const worker = recordingWorker(t);
    const runner = createGlinerRedactionRunner(worker.configuration);
    t.after(() => runner.close());
    try {
        for (let position = 1_485; position <= 1_512; position++) for (const filler of ['a ', 'a']) {
            const text = filler.repeat(1_600).slice(0, position - 1) + ' Xdema Zcase ' + filler.repeat(1_600);
            const spans = await runner.extract(text);
            assert.deepEqual(spans.map(span => [span.start, span.end, span.text]), [[position, position + 11, 'Xdema Zcase']]);
        }
    } finally { await runner.close(); }
});

test('Mac runner keeps a name whole after a long run without blanks at the window boundary', onMac, async t => {
    for (const run of [150, 155, 159, 200, 700]) for (const shift of [0, 5, 6, 11]) {
        const text = 'a '.repeat(800).slice(0, 1_500 - run - shift - 1) + ' ' + '_'.repeat(run) + 'Xdema Zcase' + '_'.repeat(1_600);
        const { offsets } = await windowed(t, text);
        assert.deepEqual(offsets, found(text, 'Xdema Zcase'), `${run}/${shift}`);
    }
});

test('Mac runner merges the same entity seen by two windows, keeping the higher confidence', onMac, async t => {
    const text = 'a '.repeat(700) + 'Yteno ' + 'a '.repeat(700);
    const { windows, spans } = await windowed(t, text);
    assert.equal(windows.filter(window => window.includes('Yteno')).length, 2);
    assert.deepEqual(spans, [{ type: 'person', start: 1_400, end: 1_405, text: 'Yteno', confidence: 0.52 }]);
});

test('Mac runner never splits a surrogate pair, with or without blanks', onMac, async t => {
    for (const prefix of ['', 'a']) {
        const text = prefix + '\u{1f600}'.repeat(1_600) + '\u{1f600}Qvart' + '\u{1f600}'.repeat(900);
        const { windows, offsets } = await windowed(t, text);
        assert.ok(windows.length > 2);
        assert.deepEqual(offsets, found(text, '\u{1f600}Qvart'));
    }
});

test('Mac runner cuts at unit separators without overlap and never joins two units', onMac, async t => {
    const units = Array.from({ length: 8 }, (_, index) => `Yteno ${'b'.repeat(900 + index)} Yteno`);
    const text = units.join(SEPARATOR);
    const { windows, offsets } = await windowed(t, text);
    assert.deepEqual(windows, units);
    assert.deepEqual(offsets, found(text, 'Yteno'));
    const uneven = ['c '.repeat(350) + 'Yteno', 'Yteno ' + 'd '.repeat(900)].join(SEPARATOR);
    const mixed = await windowed(t, uneven);
    assert.deepEqual(mixed.offsets, found(uneven, 'Yteno'));
    assert.ok(mixed.windows.slice(1).every(window => !window.includes('\u241e')));
});

test('Mac runner rejects more than 512 distinct entities across windows', onMac, async t => {
    const worker = recordingWorker(t, "people = [{'start': i, 'end': i + 1, 'text': text[i], 'confidence': 1} for i in range(300)]");
    const runner = createGlinerRedactionRunner(worker.configuration);
    t.after(() => runner.close());
    await assert.rejects(runner.extract('a '.repeat(1_500)), unavailable);
    await runner.close();
});

test('Mac runner stops between two windows when the signal aborts and closes the worker', onMac, async t => {
    const worker = recordingWorker(t);
    const runner = createGlinerRedactionRunner(worker.configuration);
    t.after(() => runner.close());
    const controller = new AbortController();
    const remove = controller.signal.removeEventListener.bind(controller.signal);
    let exchanges = 0;
    let sent = -1;
    controller.signal.removeEventListener = (...args: Parameters<typeof remove>) => {
        remove(...args);
        if (++exchanges !== 2) return;
        sent = worker.requests().length;
        controller.abort();
    };
    await assert.rejects(runner.extract('a '.repeat(4_000), controller.signal), unavailable);
    assert.deepEqual([exchanges, sent], [2, 1]);
    assert.equal(existsSync(onlyNewPrivateDirectory(spawnedPrivateDirectories.length - 1)), false);
    await assert.rejects(runner.extract('Sintetico'), unavailable);
});

test('Mac warm pool serves three preparations from one process with separate sessions', onMac, async t => {
    const worker = recordingWorker(t);
    const pool = warmPool(t);
    const nonces = new Set<string>();
    try {
        for (const note of ['uno', 'due', 'tre']) {
            const source = `Xdema Zcase ${note}`;
            const job = createContentPreparation(emissionPlan([emissionUnit(source)]), { ...worker.configuration, pool }, text => ({ text }));
            const read = readPreparedContent(await job.ready);
            const nonce = /\[\[MF_PER1_([a-z2-7]{8})\]\]/u.exec(read.payload)?.[1];
            assert.ok(nonce && !read.payload.includes('Xdema'));
            nonces.add(nonce);
            assert.equal(read.restoreText(`[[MF_PER1_${nonce}]]`), 'Xdema Zcase');
            await job.close();
            assert.throws(() => read.restoreText(`[[MF_PER1_${nonce}]]`), /ai_preparation_invalid/u);
            assert.equal(pool.size(), 1);
        }
        assert.equal(nonces.size, 3);
        assert.equal(worker.directories().length, 1);
        assert.equal(new Set(worker.requests().map(request => request.pid)).size, 1);
        assert.deepEqual(worker.requests().map(request => request.text), ['Xdema Zcase uno', 'Xdema Zcase due', 'Xdema Zcase tre']);
    } finally { await pool.closeAll(); }
    assert.equal(pool.size(), 0);
    assert.ok(worker.directories().every(directory => !existsSync(directory)));
});

test('Mac warm pool serializes concurrent requests in arrival order', onMac, async t => {
    const worker = recordingWorker(t);
    const pool = warmPool(t);
    try {
        const texts = ['a '.repeat(1_000), 'Yteno', 'terzo'];
        const results = await Promise.all(texts.map(text => pool.extract(worker.configuration, text)));
        assert.deepEqual(results.map(result => result.spans.length), [0, 1, 0]);
        assert.deepEqual(results.map(result => result.runtimeIdentity), [null, null, null]);
        assert.equal(worker.directories().length, 1);
        const sent = worker.requests().map(request => request.text);
        assert.ok(sent.slice(0, -2).every(text => text.startsWith('a ')));
        assert.deepEqual(sent.slice(-2), texts.slice(1));
    } finally { await pool.closeAll(); }
});

test('Mac warm pool detaches an aborted waiter at once and spares the running request', onMac, async t => {
    const worker = recordingWorker(t);
    const pool = warmPool(t);
    const running = new AbortController(), waiting = new AbortController();
    try {
        const active = pool.extract(worker.configuration, 'BLOCCA', running.signal);
        const queued = pool.extract(worker.configuration, 'annullato', waiting.signal);
        const next = pool.extract(worker.configuration, 'Yteno');
        const activeRejected = assert.rejects(active, unavailable);
        await until(() => worker.requests().length === 1);
        waiting.abort();
        await assert.rejects(queued, unavailable);
        assert.equal(pool.size(), 1);
        assert.equal(worker.directories().length, 1);
        running.abort();
        await activeRejected;
        assert.equal((await next).spans.length, 1);
        assert.equal(worker.directories().length, 2);
        assert.deepEqual(worker.directories().map(directory => existsSync(directory)), [false, true]);
        assert.deepEqual(worker.requests().map(request => request.text), ['Yteno']);
    } finally { await pool.closeAll(); }
});

test('Mac warm pool drops a failed worker and starts a clean one for the next request', onMac, async t => {
    const worker = recordingWorker(t);
    const pool = warmPool(t);
    try {
        await pool.extract(worker.configuration, 'primo');
        await assert.rejects(pool.extract(worker.configuration, 'ERRORE'), unavailable);
        assert.equal(pool.size(), 0);
        assert.ok(worker.directories().every(directory => !existsSync(directory)));
        assert.equal((await pool.extract(worker.configuration, 'Yteno')).spans.length, 1);
        assert.equal(worker.directories().length, 2);
    } finally { await pool.closeAll(); }
});

test('Mac closing a preparation during extraction terminates the pooled worker', onMac, async t => {
    const worker = recordingWorker(t);
    const pool = warmPool(t);
    const job = createContentPreparation(emissionPlan([emissionUnit('BLOCCA')]), { ...worker.configuration, pool }, text => ({ text }));
    await until(() => worker.requests().length === 1);
    await job.close();
    await assert.rejects(job.ready, { message: 'ai_preparation_invalid' });
    assert.equal(pool.size(), 0);
    assert.ok(worker.directories().every(directory => !existsSync(directory)));
});

test('Mac warm pool retires an idle worker and removes its private directory', onMac, async t => {
    const worker = recordingWorker(t);
    const pool = warmPool(t, { idleTimeoutMs: 50 });
    await pool.extract(worker.configuration, 'primo');
    const [directory] = worker.directories();
    assert.ok(directory && existsSync(directory));
    await until(() => pool.size() === 0 && !existsSync(directory));
    await pool.extract(worker.configuration, 'secondo');
    assert.equal(worker.directories().length, 2);
    await pool.closeAll();
});

test('warm pool rejects lifetime limits that are not finite, positive and capped', () => {
    for (const value of [0, -1, Number.NaN, Infinity, 2_147_483_647]) for (const name of ['idleTimeoutMs', 'maxWorkerAgeMs', 'maxRequestsPerWorker']) {
        assert.throws(() => createWarmGlinerPool({ [name]: value }), unavailable, `${name}=${value}`);
    }
    for (const options of [{ idleTimeoutMs: 120_001 }, { maxWorkerAgeMs: 600_001 }, { maxRequestsPerWorker: 129 }, { maxRequestsPerWorker: 1.5 }]) {
        assert.throws(() => createWarmGlinerPool(options), unavailable);
    }
    createWarmGlinerPool({ idleTimeoutMs: 120_000, maxWorkerAgeMs: 600_000, maxRequestsPerWorker: 128 });
});

test('Mac warm pool defaults to 30 idle seconds, 10 minutes of age and 64 requests per worker', onMac, async t => {
    const worker = recordingWorker(t);
    const pool = warmPool(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const { mock: timers } = t.mock.method(globalThis, 'setTimeout');
    const lastDelay = () => timers.calls.at(-1)?.arguments[1];
    await pool.extract(worker.configuration, 'Yteno');
    assert.equal(lastDelay(), 30_000);
    now += 599_000;
    await pool.extract(worker.configuration, 'Yteno');
    assert.equal(lastDelay(), 1_000);
    now -= 599_000;
    for (let request = 3; request <= 63; request++) await pool.extract(worker.configuration, 'Yteno');
    assert.equal(pool.size(), 1);
    await pool.extract(worker.configuration, 'Yteno');
    assert.equal(pool.size(), 0);
    assert.equal(worker.directories().length, 1);
    await pool.extract(worker.configuration, 'Yteno');
    assert.equal(pool.size(), 1);
    assert.equal(worker.directories().length, 2);
    await pool.closeAll();
});

test('Mac warm pool recycles a worker after its last allowed request, even with a queue', onMac, async t => {
    const worker = recordingWorker(t, "people[0]['confidence'] = os.getpid() / 10_000_000");
    const pool = warmPool(t, { maxRequestsPerWorker: 2 });
    const results = await Promise.all([1, 2, 3].map(() => pool.extract(worker.configuration, 'Yteno')));
    const [first, second, third] = results.map(result => result.spans[0]?.confidence);
    assert.ok(first && third);
    assert.equal(first, second);
    assert.notEqual(second, third);
    assert.deepEqual(worker.directories().map(directory => existsSync(directory)), [false, true]);
    await pool.closeAll();
});

test('Mac warm pool recycles a worker that outlives its maximum age, idle or busy', onMac, async t => {
    const worker = recordingWorker(t, "time.sleep(0.1 if 'lento' in text else 0)");
    const idle = warmPool(t, { maxWorkerAgeMs: 2_000 });
    await idle.extract(worker.configuration, 'primo');
    const pids = worker.requests().map(request => request.pid);
    await until(() => idle.size() === 0 && worker.directories().every(directory => !existsSync(directory)));
    await idle.extract(worker.configuration, 'secondo');
    assert.equal(new Set([...pids, ...worker.requests().map(request => request.pid)]).size, 2);
    await idle.closeAll();
    const busy = warmPool(t, { maxWorkerAgeMs: 50 });
    await busy.extract(worker.configuration, 'lento');
    assert.equal(busy.size(), 0);
    assert.ok(worker.directories().every(directory => !existsSync(directory)));
});

test('Mac warm pool closeAll stops running and queued work, then allows a fresh start', onMac, async t => {
    const other = recordingWorker(t);
    const pool = warmPool(t);
    await pool.extract(other.configuration, 'altro');
    const worker = recordingWorker(t);
    const pending = [pool.extract(worker.configuration, 'BLOCCA'), pool.extract(worker.configuration, 'coda')].map(job => assert.rejects(job, unavailable));
    await until(() => worker.requests().length === 1);
    assert.equal(pool.size(), 2);
    await pool.closeAll();
    await Promise.all(pending);
    assert.equal(pool.size(), 0);
    assert.ok(other.directories().every(directory => !existsSync(directory)));
    assert.equal((await pool.extract(worker.configuration, 'Yteno')).spans.length, 1);
    await pool.closeAll();
});

test('Mac warm pool closeAll reports an unconfirmed cleanup until it succeeds', requiresMacFilePermissions, async t => {
    const worker = workerWithReadOnlyFiles(t);
    const pool = warmPool(t);
    await pool.extract(worker.configuration, 'Sintetico');
    await assert.rejects(pool.closeAll(), { message: 'local_redaction_cleanup_unconfirmed' });
    await assert.rejects(pool.closeAll(), { message: 'local_redaction_cleanup_unconfirmed' });
    chmodSync(path.join(worker.directory(), 'locked'), 0o700);
    await pool.closeAll();
    assert.equal(existsSync(worker.directory()), false);
});
