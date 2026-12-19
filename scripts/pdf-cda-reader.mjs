import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream, PDFString } from 'pdf-lib';
import { SaxesParser } from 'saxes';

const CDA = 'urn:hl7-org:v3';
const SDTC = 'urn:hl7-org:sdtc';
const DOCUMENT_MODELS = new Set(['POCD_HD000040', 'POCD_MT000040UV02']);
const MAX_ATTACHMENTS = 16;
const MAX_XML_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const MAX_XML_NODES = 8000;
const MAX_XML_DEPTH = 24;
const MAX_SECTIONS = 96;
const MAX_CODES = 512;

const name = PDFName.of;
const isName = (value, key) => value === name(key);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const absent = { status: 'absent' };
const hold = (reason) => ({ status: 'abstained', reason });
class UnsupportedAttachment extends Error {}
class AmbiguousAttachment extends Error {}
class ResourceLimit extends Error {}
class Draft extends Error {}
class AmbiguousIdentity extends Error {}
class InvalidCda extends Error {}

function pdfString(value) {
    if (!(value instanceof PDFString || value instanceof PDFHexString)) throw new AmbiguousAttachment();
    return value.decodeText();
}

function collectSpecs(pdf) {
    const specs = new Set();
    function add(spec) {
        if (!(spec instanceof PDFDict)) throw new AmbiguousAttachment();
        specs.add(spec);
        if (specs.size > MAX_ATTACHMENTS) throw new ResourceLimit();
    }
    function assoc(dict) {
        const raw = dict.get(name('AF'));
        if (raw === undefined) return;
        const array = dict.context.lookup(raw);
        if (!(array instanceof PDFArray)) throw new AmbiguousAttachment();
        if (array.size() > MAX_ATTACHMENTS) throw new ResourceLimit();
        for (let index = 0; index < array.size(); index += 1) add(array.lookup(index));
    }
    const visited = new Set();
    const keys = new Set();
    function tree(node) {
        if (!(node instanceof PDFDict) || visited.has(node)) throw new AmbiguousAttachment();
        visited.add(node);
        if (visited.size > 64) throw new ResourceLimit();
        const entries = node.get(name('Names'));
        const children = node.get(name('Kids'));
        if (!!entries === !!children) throw new AmbiguousAttachment();
        const array = node.context.lookup(entries ?? children);
        if (!(array instanceof PDFArray)) throw new AmbiguousAttachment();
        if (entries) {
            if (array.size() % 2 !== 0) throw new AmbiguousAttachment();
            if (array.size() > MAX_ATTACHMENTS * 2) throw new ResourceLimit();
            for (let index = 0; index < array.size(); index += 2) {
                const key = pdfString(array.lookup(index));
                if (keys.has(key)) throw new AmbiguousAttachment();
                keys.add(key);
                add(array.lookup(index + 1));
            }
        } else {
            if (array.size() > 64) throw new ResourceLimit();
            for (let index = 0; index < array.size(); index += 1) tree(array.lookup(index));
        }
    }

    const names = pdf.catalog.get(name('Names'));
    if (names !== undefined) {
        const directory = pdf.context.lookup(names);
        if (!(directory instanceof PDFDict)) throw new AmbiguousAttachment();
        if (directory.has(name('EmbeddedFiles'))) tree(directory.lookup(name('EmbeddedFiles')));
    }
    assoc(pdf.catalog);
    for (const { node } of pdf.getPages()) {
        assoc(node);
        const annotations = node.Annots();
        for (let index = 0; annotations && index < annotations.size(); index += 1) {
            const annotation = annotations.lookup(index);
            if (!(annotation instanceof PDFDict)) continue;
            if (isName(annotation.lookup(name('Subtype')), 'FileAttachment')) add(annotation.lookup(name('FS')));
        }
    }
    return specs;
}

function readStream(spec) {
    const files = spec.lookup(name('EF'));
    if (!(files instanceof PDFDict) || spec.has(name('RF'))) throw new UnsupportedAttachment();
    const streams = new Set(files.entries().map(([, ref]) => files.context.lookup(ref)));
    if (streams.size !== 1) throw new AmbiguousAttachment();
    const [stream] = streams;
    if (!(stream instanceof PDFRawStream)) throw new UnsupportedAttachment();
    const filter = stream.dict.lookup(name('Filter'));
    const soleFilter = filter instanceof PDFArray && filter.size() === 1 ? filter.lookup(0) : filter;
    const bytes = stream.getContents();
    if (stream.dict.has(name('F')) || stream.dict.has(name('FFilter')) || stream.dict.has(name('DecodeParms'))) {
        throw new UnsupportedAttachment();
    }
    if (!filter) {
        if (bytes.length > MAX_XML_BYTES) throw new ResourceLimit();
        return { stream, bytes };
    }
    if (!isName(soleFilter, 'FlateDecode')) throw new UnsupportedAttachment();
    if (bytes.length > MAX_XML_BYTES) throw new ResourceLimit();
    try { return { stream, bytes: inflateSync(bytes, { maxOutputLength: MAX_XML_BYTES }) }; }
    catch (error) {
        if (error?.code === 'ERR_BUFFER_TOO_LARGE') throw new ResourceLimit();
        throw new UnsupportedAttachment();
    }
}

function xmlText(bytes) {
    const utf16 = bytes[0] === 255 && bytes[1] === 254 || bytes[0] === 254 && bytes[1] === 255;
    const bom = bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191 ? 3 : 0;
    const first = bytes.subarray(bom).find((byte) => ![9, 10, 13, 32].includes(byte));
    const utf16Be = bytes[0] === 0 && bytes[1] === 60;
    const utf16Le = bytes[0] === 60 && bytes[1] === 0;
    if (!utf16 && !utf16Be && first !== 60) return null;
    const encoding = utf16Be || bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : utf16 || utf16Le ? 'utf-16le' : 'utf-8';
    if (encoding === 'utf-8' && !bom) {
        const declaration = Buffer.from(bytes.subarray(0, 512)).toString('latin1');
        if (/^<\?xml[ \t\r\n]+[^?]*\sencoding\s*=\s*(["'])ISO-8859-1\1[^?]*\?>/iu.test(declaration)) {
            return { text: Buffer.from(bytes).toString('latin1'), encoding: 'iso-8859-1' };
        }
    }
    return { text: new TextDecoder(encoding, { fatal: true }).decode(bytes), encoding };
}

function parseXml(xml) {
    const parser = new SaxesParser({ xmlns: true });
    const stack = [];
    let root;
    let nodeCount = 0;
    let clinicalDocuments = 0;
    parser.on('error', () => { throw new InvalidCda(); });
    parser.on('doctype', () => { throw new InvalidCda(); });
    parser.on('xmldecl', ({ encoding }) => {
        if (!encoding) return;
        const declared = encoding.toLowerCase();
        if (declared !== xml.encoding && !(declared === 'utf-16' && xml.encoding.startsWith('utf-16'))) throw new InvalidCda();
    });
    function appendText(text) {
        const node = stack.at(-1);
        if (node) node.content.push(text);
    }
    parser.on('text', appendText);
    parser.on('cdata', appendText);
    parser.on('opentag', (tag) => {
        if (++nodeCount > MAX_XML_NODES || stack.length >= MAX_XML_DEPTH) throw new ResourceLimit();
        if (tag.local === 'ClinicalDocument') clinicalDocuments += 1;
        const parent = stack.at(-1);
        const key = `${tag.uri}|${tag.local}`;
        const index = (parent?.counts.get(key) ?? 0) + 1;
        parent?.counts.set(key, index);
        const node = { local: tag.local, uri: tag.uri, attributes: tag.attributes, content: [], counts: new Map(),
            path: `${parent?.path ?? ''}/${tag.local}[${index}]` };
        if (parent) parent.content.push(node);
        else root = node;
        stack.push(node);
    });
    parser.on('closetag', () => stack.pop());
    parser.write(xml.text).close();
    if (!clinicalDocuments) return null;
    if (clinicalDocuments !== 1 || root?.local !== 'ClinicalDocument' || root.uri !== CDA) throw new InvalidCda();
    return root;
}

const attr = (node, key) => node?.attributes[key]?.uri === '' ? node.attributes[key].value : undefined;
const children = (node, local, uri = CDA) => node?.content.filter((child) =>
    typeof child !== 'string' && child.uri === uri && (!local || child.local === local)) ?? [];
function single(node, local, uri) {
    const matches = children(node, local, uri);
    if (matches.length > 1) throw new InvalidCda();
    return matches[0];
}

const BLOCK = new Set(['paragraph', 'br', 'list', 'item', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption']);
function narrative(node) {
    if (!node || node.uri !== CDA) return '';
    const text = node.content.map((child) => typeof child === 'string' ? child : narrative(child)).join('');
    return BLOCK.has(node.local) ? ` ${text} ` : text;
}
const prose = (node) => narrative(node).normalize('NFC').replace(/\s+/gu, ' ').trim();

function subject(root) {
    const targets = children(root, 'recordTarget');
    const roles = children(targets[0], 'patientRole');
    const people = children(roles[0], 'patient');
    if (targets.length !== 1 || roles.length !== 1 || people.length !== 1) throw new AmbiguousIdentity();
    const identifiers = children(roles[0], 'id').flatMap((node) => {
        const root = attr(node, 'root');
        const extension = attr(node, 'extension');
        return root && extension && !attr(node, 'nullFlavor') ? [{ root, extension }] : [];
    });
    const names = children(people[0], 'name').filter((node) => !attr(node, 'nullFlavor'));
    const birthdays = children(people[0], 'birthTime');
    if (names.length > 1 || birthdays.length > 1) throw new AmbiguousIdentity();
    const firstName = children(names[0], 'given').map(prose).join(' ').trim();
    const lastName = children(names[0], 'family').map(prose).join(' ').trim();
    const birthTime = attr(birthdays[0], 'value') ?? null;
    return { identifiers, firstName, lastName, birthTime };
}

function headerDocumentDate(root) {
    const times = children(root, 'effectiveTime');
    const [time] = times;
    const value = attr(time, 'value');
    if (times.length !== 1 || !value || attr(time, 'nullFlavor') !== undefined
        || time.content.some((child) => typeof child !== 'string' || child.trim())) return undefined;
    const match = /^(\d{4})(\d{2})(\d{2})(?:(?:[01]\d|2[0-3])(?:(?:[0-5]\d)(?:(?:[0-5]\d)(?:\.\d{1,4})?)?)?)?(?:[+-](?:0\d|1[0-4])[0-5]\d)?$/u.exec(value);
    if (!match || match[0] !== value || match[1] === '0000' || /[+-]14(?!00)\d{2}$/u.test(value)) return undefined;
    const [, year, month, dayOfMonth] = match;
    const day = `${year}-${month}-${dayOfMonth}`;
    const parsed = new Date(`${day}T00:00:00Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) return undefined;
    return { day, value, path: `${time.path}/@value` };
}

function instanceIdentifier(node) {
    const root = attr(node, 'root');
    const extension = attr(node, 'extension');
    return root && !attr(node, 'nullFlavor') ? { root, ...(extension ? { extension } : {}) } : undefined;
}

function documentLifecycle(root) {
    const authenticators = children(root, 'legalAuthenticator');
    const codes = authenticators.length === 1 ? children(authenticators[0], 'signatureCode') : [];
    const signature = codes.length === 1 && attr(codes[0], 'code') === 'S' && !attr(codes[0], 'nullFlavor')
        ? { path: `${codes[0].path}/@code`, code: 'S' } : undefined;
    const id = instanceIdentifier(single(root, 'id'));
    const setId = instanceIdentifier(single(root, 'setId'));
    const version = attr(single(root, 'versionNumber'), 'value');
    const versionNumber = /^[1-9]\d{0,8}$/u.test(version ?? '') ? Number(version) : undefined;
    const relatedDocuments = children(root, 'relatedDocument').map((node) => attr(node, 'typeCode') ?? 'missing');
    if (relatedDocuments.length > 8) throw new InvalidCda();
    return { ...(signature ? { signature } : {}), ...(id ? { id } : {}), ...(setId ? { setId } : {}),
        ...(versionNumber ? { versionNumber } : {}), relatedDocuments };
}

function parseCda(root, bytes) {
    const typeId = single(root, 'typeId');
    if (attr(typeId, 'root') !== '2.16.840.1.113883.1.3' || !DOCUMENT_MODELS.has(attr(typeId, 'extension'))) throw new InvalidCda();
    const title = prose(single(root, 'title'));
    const statuses = [...children(root, 'statusCode'), ...children(root, 'statusCode', SDTC)];
    if (statuses.some((status) => attr(status, 'code') !== 'completed')
        || statuses.length > 1 || /\b(?:bozza|draft|preliminar[ey])\b/iu.test(title)) throw new Draft();
    const lifecycle = documentLifecycle(root);
    const patient = subject(root);
    const documentDate = headerDocumentDate(root);
    const body = single(single(root, 'component'), 'structuredBody');
    if (!body) throw new InvalidCda();
    const blocks = [];
    function declaredCode(node, parent) {
        const code = attr(node, 'code');
        if (!code?.trim() || attr(node, 'nullFlavor')) return null;
        const quantities = parent?.local === 'observation' && node.local === 'code'
            && attr(parent, 'moodCode') === 'EVN' && [undefined, 'false', '0'].includes(attr(parent, 'negationInd'))
            ? children(parent, 'value') : [];
        const quantity = quantities.length === 1 && !attr(quantities[0], 'nullFlavor') ? quantities[0] : undefined;
        const value = attr(quantity, 'value');
        const unit = attr(quantity, 'unit');
        return { path: node.path, code, codeSystem: attr(node, 'codeSystem') ?? null, displayName: attr(node, 'displayName') ?? null,
            ...(value && unit ? { quantity: { value, unit } } : {}) };
    }
    function* descendants(node) {
        for (const child of children(node)) {
            if (child.local === 'text' || child.local === 'originalText') continue;
            const code = declaredCode(child, node);
            if (code) yield code;
            yield* descendants(child);
        }
    }
    function visit(container) {
        for (const component of children(container, 'component')) {
            const section = single(component, 'section');
            if (!section) throw new InvalidCda();
            if (blocks.length >= MAX_SECTIONS) throw new ResourceLimit();
            const header = single(section, 'code');
            const declared = header && declaredCode(header);
            blocks.push({ header, entries: children(section, 'entry'), data: { path: section.path,
                title: prose(single(section, 'title')), narrative: prose(single(section, 'text')), codes: declared ? [declared] : [] } });
            visit(section);
        }
    }
    visit(body);
    const sections = blocks.map(({ data }) => data);
    let codeCount = sections.reduce((total, section) => total + section.codes.length, 0);
    let hasCodedEntry = false;
    function project(section, codes, inEntry) {
        for (const code of codes) {
            if (inEntry) hasCodedEntry = true;
            if (codeCount === MAX_CODES) section.codesOmitted = true;
            else {
                section.codes.push(code);
                codeCount += 1;
            }
        }
    }
    for (const { header, entries, data } of blocks) {
        if (header) project(data, descendants(header), false);
        for (const entry of entries) project(data, descendants(entry), true);
    }
    if (!sections.some((section) => section.narrative) && !hasCodedEntry) throw new InvalidCda();
    const coverage = sections.some((section) => section.codesOmitted) ? { coverage: 'partial' } : {};
    return { attachmentSha256: sha256(bytes), title, patient, sections, ...coverage, lifecycle, ...(documentDate ? { documentDate } : {}) };
}

export async function inspectPdfCda(source) {
    try {
        const pdf = await PDFDocument.load(source, { ignoreEncryption: false, throwOnInvalidObject: true, updateMetadata: false, capNumbers: true });
        const seen = new Set();
        let cda = null;
        let size = 0;
        for (const spec of collectSpecs(pdf)) {
            const { stream, bytes } = readStream(spec);
            if (seen.has(stream)) continue;
            seen.add(stream);
            size += bytes.length;
            if (size > MAX_TOTAL_BYTES) throw new ResourceLimit();
            const xml = xmlText(bytes);
            const root = xml && parseXml(xml);
            if (!root) continue;
            if (cda) throw new AmbiguousAttachment();
            cda = parseCda(root, bytes);
        }
        return cda ? { status: 'structured', sourceSha256: sha256(source), ...cda } : absent;
    } catch (error) {
        if (error instanceof ResourceLimit) return hold('resource_limit');
        if (error instanceof AmbiguousAttachment) return hold('ambiguous_attachment');
        if (error instanceof AmbiguousIdentity) return hold('ambiguous_identity');
        if (error instanceof Draft) return hold('draft');
        if (error instanceof UnsupportedAttachment) return hold('unsupported_attachment');
        if (error instanceof InvalidCda || error instanceof TypeError && error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return hold('invalid_xml_or_cda');
        return hold('unavailable');
    }
}
