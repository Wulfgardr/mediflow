import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fs.realpathSync(path.join(import.meta.dirname, '..'));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function resolveReference(root, file, manifest) {
    if (typeof file !== 'string' || !file || path.posix.isAbsolute(file)
        || path.posix.normalize(file) !== file || file === '..' || file.startsWith('../')
        || /[\\:\t\r\n]/u.test(file) || file.includes('\0')) {
        throw new Error(`${manifest}: invalid repository path ${JSON.stringify(file)}.`);
    }

    let resolved;
    try {
        resolved = fs.realpathSync.native(path.join(root, file));
    } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        throw new Error(`${manifest}: missing path ${file}.`, { cause: error });
    }
    if (!resolved.startsWith(root + path.sep)) {
        throw new Error(`${manifest}: path ${file} escapes the repository.`);
    }
    return resolved;
}

export function verifyCoverageHashes(root, manifest) {
    let coverage;
    try {
        coverage = JSON.parse(fs.readFileSync(resolveReference(root, manifest, manifest), 'utf8'));
    } catch (error) {
        throw new Error(`Cannot read formal coverage manifest ${manifest}: ${error.message}`, { cause: error });
    }
    const files = coverage?.files;
    if (!files || typeof files !== 'object' || Array.isArray(files) || Object.keys(files).length === 0) {
        throw new Error(`${manifest}: expected a nonempty files mapping.`);
    }

    const mappedFiles = Object.keys(files).sort();
    for (const file of mappedFiles) {
        const resolved = resolveReference(root, file, manifest);
        if (!fs.statSync(resolved).isFile()) throw new Error(`${manifest}: expected a file at ${file}.`);
        if (sha256(fs.readFileSync(resolved)) !== files[file]) {
            throw new Error(`${manifest}: formal coverage drift in ${file}. Review the code against the model before updating its hash.`);
        }
    }

    if (Object.hasOwn(coverage, 'filesSha256')) {
        const expected = sha256(mappedFiles.map((file) => `${file}\t${files[file]}\n`).join(''));
        if (coverage.filesSha256 !== expected) {
            throw new Error(`${manifest}: filesSha256 differs from the mapped file set.`);
        }
    }

    if (Object.hasOwn(coverage, 'verificationInputs') && !Array.isArray(coverage.verificationInputs)) {
        throw new Error(`${manifest}: expected verificationInputs to be an array of paths.`);
    }
    for (const file of coverage.verificationInputs ?? []) resolveReference(root, file, manifest);
}

export function checkFormalCoverage(root = ROOT) {
    const manifests = fs.globSync('docs/formal/*/{coverage,*-coverage}.json', { cwd: root }).sort();
    if (manifests.length === 0) throw new Error('No formal coverage manifests found in docs/formal.');
    for (const manifest of manifests) verifyCoverageHashes(root, manifest.split(path.sep).join('/'));
    return manifests.length;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        console.log(`Formal coverage: ${checkFormalCoverage()} manifests match the repository.`);
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
