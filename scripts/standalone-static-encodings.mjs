import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const cacheName = 'mediflow-static-encodings';
const indexName = 'representations.json';
const digest = data => createHash('sha256').update(data).digest('hex');

export function stageStaticEncodings(web, distDir) {
  const staticRoot = path.join(web, distDir, 'static');
  const cache = path.join(web, cacheName);
  fs.mkdirSync(cache, { recursive: true });
  const assets = {};
  for (const entry of fs.readdirSync(staticRoot, { recursive: true, withFileTypes: true })) {
    const extension = path.extname(entry.name);
    if (!entry.isFile() || !['.js', '.css'].includes(extension)) continue;
    const file = path.join(entry.parentPath, entry.name);
    const key = '/' + path.relative(staticRoot, file).split(path.sep).join('/');
    const plain = fs.readFileSync(file);
    const representations = { identity: digest(plain) };
    for (const [encoding, bytes] of [
      ['br', brotliCompressSync(plain, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } })],
      ['gzip', gzipSync(plain)],
    ]) {
      representations[encoding] = digest(bytes);
      fs.writeFileSync(path.join(cache, representations[encoding] + extension), bytes);
    }
    assets[key] = representations;
  }
  fs.writeFileSync(path.join(cache, indexName), JSON.stringify(assets));

  const nextModule = 'node_modules/next/dist/server/serve-static.js';
  const adapter = 'scripts/standalone-static-encodings.mjs';
  const relativeAdapter = path.posix.relative(path.posix.dirname(nextModule), adapter);
  const registration = `\nmodule.exports = require(${JSON.stringify(relativeAdapter)}).withStaticEncodings(module.exports, ${JSON.stringify(distDir)});\n`;
  const target = path.join(web, nextModule);
  const original = fs.readFileSync(new URL('../' + nextModule, import.meta.url), 'utf8');
  const prepared = original + registration;
  const existing = fs.readFileSync(target, 'utf8');
  if (existing !== original && existing !== prepared) throw new Error('Unexpected standalone Next static handler');
  fs.mkdirSync(path.join(web, 'scripts'), { recursive: true });
  fs.copyFileSync(import.meta.filename, path.join(web, adapter));
  if (existing !== prepared) fs.writeFileSync(target, prepared);
}

function preferredEncoding(header = '') {
  const weights = new Map();
  for (const part of header.toLowerCase().split(',')) {
    const [coding, ...parameters] = part.trim().split(/\s*;\s*/u);
    const quality = /^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u.exec(parameters.join(';'));
    weights.set(coding === 'x-gzip' ? 'gzip' : coding, parameters.length ? Number(quality?.[1] ?? 0) : 1);
  }
  let selected;
  let best = 0;
  for (const coding of ['br', 'gzip', 'identity']) {
    const weight = weights.get(coding) ?? weights.get('*') ?? 0;
    if (weight > best) {
      selected = coding;
      best = weight;
    }
  }
  return selected ?? ((weights.get('identity') ?? weights.get('*')) === 0 ? null : 'identity');
}

export function withStaticEncodings(next, distDir) {
  const web = path.resolve(import.meta.dirname, '..');
  const staticRoot = path.join(web, distDir, 'static');
  const cache = path.join(web, cacheName);
  const assets = new Map(Object.entries(JSON.parse(fs.readFileSync(path.join(cache, indexName), 'utf8'))));
  async function serveStatic(req, res, itemPath, options) {
    if (options?.root !== staticRoot) return next.serveStatic(req, res, itemPath, options);
    let asset;
    try {
      asset = assets.get(decodeURIComponent(itemPath));
    } catch {
      return next.serveStatic(req, res, itemPath, options);
    }
    const policy = String(res.getHeader('Cache-Control') ?? '');
    if (!asset || !policy.split(/\s*,\s*/u).includes('immutable')) return next.serveStatic(req, res, itemPath, options);
    const vary = String(res.getHeader('Vary') ?? '').toLowerCase().split(/\s*,\s*/u);
    if (!vary.includes('*') && !vary.includes('accept-encoding')) res.appendHeader('Vary', 'Accept-Encoding');

    const encoding = preferredEncoding(req.headers['accept-encoding']);
    if (!encoding) {
      res.statusCode = 406;
      res.setHeader('Cache-Control', 'no-store');
      return res.end();
    }
    if (options.etag !== false) res.setHeader('ETag', `"${asset[encoding]}"`);
    const encoded = encoding !== 'identity';
    if (encoded) res.setHeader('Content-Encoding', encoding);
    else res.setHeader('Cache-Control', policy + ', no-transform');
    try {
      if (!encoded) return await next.serveStatic(req, res, itemPath, options);
      return await next.serveStatic(req, res, asset[encoding] + path.extname(itemPath), { ...options, root: cache });
    } catch (error) {
      if (!res.headersSent) {
        for (const header of ['Content-Encoding', 'Content-Type', 'Content-Length', 'ETag', 'Last-Modified', 'Accept-Ranges']) {
          res.removeHeader(header);
        }
        res.setHeader('Cache-Control', 'no-store');
        if (error.statusCode === 412 || error.statusCode === 416) {
          res.statusCode = error.statusCode;
          return res.end();
        }
      }
      throw error;
    }
  }
  return { ...next, serveStatic };
}
