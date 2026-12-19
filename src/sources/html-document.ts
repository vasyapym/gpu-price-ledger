import { parse, type DefaultTreeAdapterMap } from 'parse5';

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];

export interface InertScriptDescriptor {
  id: string | null;
  type: string | null;
  text: string;
  order: number;
  hasStartTag: boolean;
  hasEndTag: boolean;
  hasSrc: boolean;
  htmlNamespace: boolean;
}

export interface InertDocument {
  text: string;
  title: string;
  headings: string[];
  scripts: InertScriptDescriptor[];
  canonicalLinks: string[];
  hasChallengeControl: boolean;
  hasConsentOnlyForm: boolean;
  hasAccessDeniedTitle: boolean;
}

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

function isElement(node: Node): node is Element {
  return (node as Element).tagName !== undefined;
}

function attrMap(element: Element): Map<string, string> {
  const result = new Map<string, string>();
  for (const attr of element.attrs ?? []) {
    result.set(attr.name.toLowerCase(), attr.value);
  }
  return result;
}

function rawText(node: Node): string {
  const record = node as { value?: unknown; childNodes?: Node[] };
  if (typeof record.value === 'string') return record.value;
  if (!record.childNodes) return '';
  let out = '';
  for (const child of record.childNodes) out += rawText(child);
  return out;
}

function collapsed(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

export class HtmlDocumentError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'HtmlDocumentError';
    this.code = code;
  }
}

export function decodeUtf8Html(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) throw new HtmlDocumentError('INVALID_BODY', 'empty HTML body');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new HtmlDocumentError('UNSUPPORTED_CHARSET', 'body is not valid UTF-8');
  }
  if (text.includes('\u0000')) throw new HtmlDocumentError('INVALID_BODY', 'body contains NUL');
  return text;
}

export function parseInertHtml(bytes: Uint8Array): InertDocument {
  const text = decodeUtf8Html(bytes);
  let document: DefaultTreeAdapterMap['document'];
  try {
    document = parse(text, { scriptingEnabled: false, sourceCodeLocationInfo: true });
  } catch {
    throw new HtmlDocumentError('INVALID_BODY', 'HTML parsing failed');
  }

  const headings: string[] = [];
  const scripts: InertScriptDescriptor[] = [];
  const canonicalLinks: string[] = [];
  let title = '';
  let hasChallengeControl = false;
  let hasConsentOnlyForm = false;
  let hasAccessDeniedTitle = false;
  let sawProductForm = false;
  let formCount = 0;

  // Iterative traversal keeps nested/foreign documents bounded and inert.
  const stack: Node[] = [document];
  let visited = 0;
  while (stack.length > 0) {
    const node = stack.pop()!;
    visited += 1;
    if (visited > 200_000) throw new HtmlDocumentError('INVALID_BODY', 'document traversal bound exceeded');
    if (!isElement(node)) {
      const childNodes = (node as { childNodes?: Node[] }).childNodes;
      if (childNodes) {
        for (let index = childNodes.length - 1; index >= 0; index -= 1) stack.push(childNodes[index]!);
      }
      continue;
    }
    const tag = node.tagName.toLowerCase();
    const attrs = attrMap(node);
    const inHtml = node.namespaceURI === HTML_NAMESPACE;
    if (!inHtml) continue;
    if (tag === 'template' || tag === 'noscript') continue;

    if (tag === 'title') {
      title = collapsed(rawText(node));
      if (/\b(доступ\s+запрещ[её]н|access\s+denied|forbidden)\b/i.test(title)) hasAccessDeniedTitle = true;
    } else if (tag === 'h1' || tag === 'h2') {
      const value = collapsed(rawText(node));
      if (value) headings.push(value);
    } else if (tag === 'script') {
      const script = node as Element;
      const location = script.sourceCodeLocation;
      const scriptChildren = (script as { childNodes?: Node[] }).childNodes ?? [];
      const scriptText = scriptChildren.map((child) => rawText(child)).join('');
      scripts.push({
        id: attrs.get('id') ?? null,
        type: attrs.get('type') ?? null,
        text: scriptText,
        order: scripts.length,
        hasStartTag: location?.startTag !== undefined,
        hasEndTag: location?.endTag !== undefined,
        hasSrc: attrs.has('src'),
        htmlNamespace: true,
      });
    } else if (tag === 'link') {
      const rel = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
      const href = attrs.get('href');
      if (rel.includes('canonical') && href !== undefined) canonicalLinks.push(href);
    } else if (tag === 'meta') {
      const equiv = (attrs.get('http-equiv') ?? '').toLowerCase();
      if (equiv === 'content-type') {
        const content = attrs.get('content') ?? '';
        const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(content)?.[1];
        if (charset && !/^utf-?8$/i.test(charset)) {
          throw new HtmlDocumentError('UNSUPPORTED_CHARSET', 'meta http-equiv declares unsupported charset');
        }
      }
      const charset = attrs.get('charset');
      if (charset && !/^utf-?8$/i.test(charset)) {
        throw new HtmlDocumentError('UNSUPPORTED_CHARSET', 'meta charset declares unsupported charset');
      }
    } else if (tag === 'form') {
      formCount += 1;
      const action = (attrs.get('action') ?? '').toLowerCase();
      if (/(captcha|challenge|verify|verification|login|signin|consent)/.test(action)) {
        hasChallengeControl = true;
      }
      const childText = collapsed(rawText(node)).toLowerCase();
      if (/(captcha|robot|подтвердите|войдите|sign in|log in|consent|cookie)/.test(childText)) {
        if (/(captcha|robot|подтвердите|sign in|log in)/.test(childText)) hasChallengeControl = true;
      }
      if (/(cookie|consent|соглас)/.test(childText) && !/(captcha|robot|подтвердите|sign in|log in)/.test(childText)) {
        hasConsentOnlyForm = true;
      }
      if (/(search|каталог|поиск)/.test(action)) sawProductForm = true;
    } else if (tag === 'input') {
      const type = (attrs.get('type') ?? '').toLowerCase();
      const name = (attrs.get('name') ?? '').toLowerCase();
      if (type === 'password' || /(captcha|csrf|captcha-response|g-recaptcha)/.test(name)) {
        hasChallengeControl = true;
      }
    } else if (tag === 'iframe') {
      const src = (attrs.get('src') ?? '').toLowerCase();
      if (/(captcha|challenge|verify)/.test(src)) hasChallengeControl = true;
    }

    const childNodes = (node as { childNodes?: Node[] }).childNodes;
    if (childNodes) {
      for (let index = childNodes.length - 1; index >= 0; index -= 1) stack.push(childNodes[index]!);
    }
  }

  if (formCount > 0 && !hasChallengeControl && !sawProductForm) {
    // Consent-only forms with no product-specific action are screened only when there are no scripts.
    if (hasConsentOnlyForm && scripts.length === 0) hasConsentOnlyForm = true;
  }
  return {
    text,
    title,
    headings,
    scripts,
    canonicalLinks,
    hasChallengeControl,
    hasConsentOnlyForm,
    hasAccessDeniedTitle,
  };
}

export function mimeEssence(value: string | null): string | null {
  if (value === null) return null;
  const essence = value.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return essence.length > 0 ? essence : null;
}

export type DenialClassification = 'HOST_CHALLENGE' | 'WRONG_PAGE_CLASS' | null;

export function screenInertDenial(doc: InertDocument): DenialClassification {
  const titleAndHeadings = `${doc.title} ${doc.headings.join(' ')}`.toLowerCase();
  if (doc.hasAccessDeniedTitle || /\b(forbidden|access denied)\b/i.test(titleAndHeadings)) {
    return 'WRONG_PAGE_CLASS';
  }
  if (doc.hasChallengeControl) return 'HOST_CHALLENGE';
  if (/(captcha|подтвердите,?\s+что\s+вы\s+человек|verify you are human|robot check|access challenge)/i.test(titleAndHeadings)) {
    return 'HOST_CHALLENGE';
  }
  if (doc.hasConsentOnlyForm && /(cookie|consent|соглас)/i.test(titleAndHeadings)) return 'HOST_CHALLENGE';
  return null;
}
