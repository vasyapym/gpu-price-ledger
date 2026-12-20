import { parse, parseFragment, type DefaultTreeAdapterMap } from 'parse5';
import {
  HtmlDocumentError,
  parseInertHtml,
  screenInertDenial,
  type InertDocument,
} from '../html-document.js';

export type DomNode = DefaultTreeAdapterMap['node'];
export type DomElement = DefaultTreeAdapterMap['element'];
export type DomDocument = DefaultTreeAdapterMap['document'];
export type DomText = DefaultTreeAdapterMap['textNode'];

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

export function isElement(node: DomNode): node is DomElement {
  return (node as DomElement).tagName !== undefined;
}

export function isHtmlElement(node: DomElement): boolean {
  return node.namespaceURI === HTML_NAMESPACE;
}

export function tagName(node: DomElement): string {
  return node.tagName.toLowerCase();
}

export function attr(node: DomElement, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const item of node.attrs ?? []) {
    if (item.name.toLowerCase() === lower) return item.value;
  }
  return undefined;
}

export function attrsObject(node: DomElement): Record<string, string> {
  const result: Record<string, string> = {};
  for (const item of node.attrs ?? []) result[item.name.toLowerCase()] = item.value;
  return result;
}

export function classNames(node: DomElement): string[] {
  const value = attr(node, 'class');
  return value ? value.split(/\s+/).filter((part) => part.length > 0) : [];
}

export function hasClass(node: DomElement, name: string): boolean {
  return classNames(node).includes(name);
}

export function collapseText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function isHiddenElement(node: DomElement): boolean {
  if (attr(node, 'hidden') !== undefined) return true;
  const style = (attr(node, 'style') ?? '').toLowerCase().replace(/\s+/g, '');
  return style.includes('display:none') || style.includes('visibility:hidden');
}

function collectText(node: DomNode, skipHidden: boolean): string {
  if (isElement(node)) {
    if (!isHtmlElement(node)) return '';
    const tag = tagName(node);
    if (tag === 'script' || tag === 'style' || tag === 'template' || tag === 'noscript') return '';
    if (skipHidden && isHiddenElement(node)) return '';
    let out = '';
    for (const child of node.childNodes ?? []) out += collectText(child, skipHidden);
    return out;
  }
  const record = node as { nodeName?: string; value?: unknown };
  if (record.nodeName === '#text' && typeof record.value === 'string') return record.value;
  if (record.nodeName === '#comment' || record.nodeName === '#documentType') return '';
  let out = '';
  for (const child of (node as { childNodes?: DomNode[] }).childNodes ?? []) {
    out += collectText(child, skipHidden);
  }
  return out;
}

export function textContent(node: DomNode): string {
  return collectText(node, false);
}

export function visibleText(node: DomNode): string {
  return collectText(node, true);
}

export function collapsedText(node: DomNode): string {
  return collapseText(textContent(node));
}

export function collapsedVisibleText(node: DomNode): string {
  return collapseText(visibleText(node));
}

export function findAll(
  root: DomNode,
  predicate: (element: DomElement) => boolean,
): DomElement[] {
  const out: DomElement[] = [];
  const stack: DomNode[] = [root];
  let visited = 0;
  while (stack.length > 0) {
    const node = stack.pop()!;
    visited += 1;
    if (visited > 200_000) break;
    if (isElement(node)) {
      if (!isHtmlElement(node)) continue;
      const tag = tagName(node);
      if (tag === 'template' || tag === 'noscript') continue;
      if (predicate(node)) out.push(node);
    }
    const children = (node as { childNodes?: DomNode[] }).childNodes;
    if (children) {
      for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]!);
    }
  }
  return out;
}

export function findFirst(
  root: DomNode,
  predicate: (element: DomElement) => boolean,
): DomElement | null {
  const stack: DomNode[] = [root];
  let visited = 0;
  while (stack.length > 0) {
    const node = stack.pop()!;
    visited += 1;
    if (visited > 200_000) break;
    if (isElement(node)) {
      if (!isHtmlElement(node)) continue;
      const tag = tagName(node);
      if (tag === 'template' || tag === 'noscript') continue;
      if (predicate(node)) return node;
    }
    const children = (node as { childNodes?: DomNode[] }).childNodes;
    if (children) {
      for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]!);
    }
  }
  return null;
}

export function closest(
  node: DomNode,
  predicate: (element: DomElement) => boolean,
): DomElement | null {
  let current = (node as { parentNode?: DomNode | null }).parentNode ?? null;
  while (current) {
    if (isElement(current) && isHtmlElement(current) && predicate(current)) return current;
    current = (current as { parentNode?: DomNode | null }).parentNode ?? null;
  }
  return null;
}

export function findAllByTag(root: DomNode, tag: string): DomElement[] {
  const lower = tag.toLowerCase();
  return findAll(root, (element) => tagName(element) === lower);
}

export function findAllByClass(root: DomNode, className: string): DomElement[] {
  return findAll(root, (element) => hasClass(element, className));
}

export function findFirstByClass(root: DomNode, className: string): DomElement | null {
  return findFirst(root, (element) => hasClass(element, className));
}

export function findByAttr(root: DomNode, name: string): DomElement[] {
  const lower = name.toLowerCase();
  return findAll(root, (element) => attr(element, lower) !== undefined);
}

export function parentElement(node: DomNode): DomElement | null {
  const parent = (node as { parentNode?: DomNode | null }).parentNode ?? null;
  return parent && isElement(parent) && isHtmlElement(parent) ? parent : null;
}

export function childElements(node: DomNode): DomElement[] {
  return ((node as { childNodes?: DomNode[] }).childNodes ?? []).filter(
    (child): child is DomElement => isElement(child) && isHtmlElement(child),
  );
}

export function htmlLang(document: DomNode): string | null {
  const html = findFirst(document, (element) => tagName(element) === 'html');
  if (!html) return null;
  const value = attr(html, 'lang');
  return value === undefined ? null : collapseText(value).toLowerCase();
}

/** Return all meta content values for a property/name key (lowercased key comparison). */
export function metaContents(document: DomNode, key: string): string[] {
  const lower = key.toLowerCase();
  const meta = findAll(document, (element) => {
    if (tagName(element) !== 'meta') return false;
    return (attr(element, 'property') ?? '').toLowerCase() === lower || (attr(element, 'name') ?? '').toLowerCase() === lower;
  });
  return meta
    .map((element) => attr(element, 'content'))
    .filter((value): value is string => value !== undefined);
}

export function resolveHttpUrl(raw: string, base: string): string | null {
  try {
    const parsed = new URL(raw.normalize('NFKC').trim(), base);
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function parseFragmentText(html: string): string {
  try {
    const fragment = parseFragment(html, { scriptingEnabled: false });
    return collapseText(visibleText(fragment as unknown as DomNode));
  } catch {
    return '';
  }
}

export interface LoadedUsDom {
  inert: InertDocument;
  document: DomDocument;
}

export function loadUsDom(
  bytes: Uint8Array,
): { ok: true; value: LoadedUsDom } | { ok: false; code: string; detail: string } {
  let inert: InertDocument;
  try {
    inert = parseInertHtml(bytes);
  } catch (error) {
    const code = error instanceof HtmlDocumentError ? error.code : 'INVALID_BODY';
    return { ok: false, code, detail: 'HTML document could not be decoded inertly' };
  }
  const denial = screenInertDenial(inert);
  if (denial) return { ok: false, code: denial, detail: 'page class is a challenge or denial/interstitial' };
  try {
    const document = parse(inert.text, { scriptingEnabled: false });
    return { ok: true, value: { inert, document } };
  } catch {
    return { ok: false, code: 'INVALID_BODY', detail: 'HTML document could not be parsed inertly' };
  }
}
