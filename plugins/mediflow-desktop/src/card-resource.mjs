import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const CARD_URI = 'ui://mediflow-desktop/card-v1.html';
export const CARD_MIME_TYPE = 'text/html;profile=mcp-app';
export const CARD_META = Object.freeze({ ui: Object.freeze({
  csp: Object.freeze({ connectDomains: Object.freeze([]), resourceDomains: Object.freeze([]), frameDomains: Object.freeze([]), baseUriDomains: Object.freeze([]) }),
  prefersBorder: true,
}) });
const SCRIPT_SLOT = '__MEDIFLOW_CARD_SCRIPT__';

export function assembleDesktopCard(template, script) {
  if (template.split(SCRIPT_SLOT).length !== 2 || /<\/script/iu.test(script) || script.includes(SCRIPT_SLOT)) throw new Error('card_unavailable');
  const html = template.replace(SCRIPT_SLOT, () => script);
  const hashes = tag => {
    const bodies = [...html.matchAll(new RegExp(`<${tag}(?: [^>]*)?>([\\s\\S]*?)</${tag}>`, 'gu'))];
    if (bodies.length !== 1) throw new Error('card_unavailable');
    return `'sha256-${createHash('sha256').update(bodies[0][1]).digest('base64')}'`;
  };
  const policy = `default-src 'none'; script-src ${hashes('script')}; style-src ${hashes('style')}; img-src 'none'; font-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;
  return html.replace('<head>', () => `<head><meta http-equiv="Content-Security-Policy" content="${policy}">`);
}

export function readDesktopCard() {
  return assembleDesktopCard(readFileSync(new URL('./card.html', import.meta.url), 'utf8'),
    readFileSync(new URL('./card.mjs', import.meta.url), 'utf8'));
}
