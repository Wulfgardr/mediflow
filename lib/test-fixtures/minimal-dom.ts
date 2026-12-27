import { isRecord } from '../is-record';

export class SyntheticNode {
    nodeType: number;
    nodeName: string;
    namespaceURI = 'http://www.w3.org/1999/xhtml';
    ownerDocument: SyntheticNode | null = null;
    parentNode: SyntheticNode | null = null;
    childNodes: SyntheticNode[] = [];
    attributes = new Map<string, string>();
    style: Record<string, unknown> = { setProperty() {} };
    data = '';
    value = '';
    checked = false;
    disabled = false;
    [key: string]: unknown;

    constructor(nodeType: number, nodeName: string) { this.nodeType = nodeType; this.nodeName = nodeName; }
    get tagName() { return this.nodeName; }
    get nodeValue() { return this.data; }
    set nodeValue(text: string) { this.data = text; }
    get firstChild(): SyntheticNode | null { return this.childNodes[0] ?? null; }
    get lastChild(): SyntheticNode | null { return this.childNodes.at(-1) ?? null; }
    get nextSibling(): SyntheticNode | null { const line: SyntheticNode[] = this.parentNode?.childNodes ?? []; return line[line.indexOf(this) + 1] ?? null; }
    get isConnected() { return true; }
    get textContent(): string { return this.nodeType === 3 ? this.data : this.childNodes.map(node => node.textContent).join(''); }
    set textContent(text: string) { this.childNodes = []; if (text) this.appendChild(createText(this.ownerDocument, text)); }
    appendChild(node: SyntheticNode) { return this.insertBefore(node, null); }
    insertBefore(node: SyntheticNode, before: SyntheticNode | null) {
        node.parentNode?.removeChild(node);
        const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
        this.childNodes.splice(at, 0, node);
        node.parentNode = this;
        return node;
    }
    removeChild(node: SyntheticNode) { this.childNodes = this.childNodes.filter(child => child !== node); node.parentNode = null; return node; }
    setAttribute(name: string, text: string) { this.attributes.set(name, String(text)); }
    removeAttribute(name: string) { this.attributes.delete(name); }
    getAttribute(name: string) { return this.attributes.get(name) ?? null; }
    hasAttribute(name: string) { return this.attributes.has(name); }
    addEventListener() {}
    removeEventListener() {}
    contains() { return false; }
    focus() {}
    all(): SyntheticNode[] { return this.childNodes.flatMap(node => [node, ...node.all()]); }
}

function createText(document: SyntheticNode | null, text: string) {
    const node = new SyntheticNode(3, '#text');
    node.ownerDocument = document;
    node.data = text;
    return node;
}

export function syntheticDocument(browser: Record<string, unknown>) {
    const document = new SyntheticNode(9, '#document');
    const create = (name: string) => { const node = new SyntheticNode(1, name.toUpperCase()); node.ownerDocument = document; return node; };
    const body = create('body');
    Object.assign(document, {
        cookie: '', body, documentElement: create('html'), head: create('head'), activeElement: body, visibilityState: 'visible', hasFocus: () => true,
        createElement: create, createElementNS: (_space: string, name: string) => create(name), createTextNode: (text: string) => createText(document, text),
        createComment: () => new SyntheticNode(8, '#comment'), querySelector: () => null, getElementById: () => null,
    });
    const window = { document, HTMLIFrameElement: class {}, HTMLElement: SyntheticNode, addEventListener() {}, removeEventListener() {}, getSelection: () => null, focus() {}, ...browser };
    document.defaultView = window;
    Object.defineProperty(globalThis, 'document', { configurable: true, value: document });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: window });
    const container = globalThis.document.createElement('div');
    if (!(container instanceof SyntheticNode)) throw new Error('DOM sintetico non installato');
    return { document, container };
}

const eventHandler = (fn: unknown) => typeof fn === 'function' ? (event: unknown) => fn(event) : undefined;

export function handlers(node: SyntheticNode) {
    const key = Object.keys(node).find(name => name.startsWith('__reactProps$'));
    const props = key && node[key];
    const { onClick, onChange, value, name, checked, type } = isRecord(props) ? props : {};
    return { onClick: eventHandler(onClick), onChange: eventHandler(onChange), value, name, checked, type };
}
