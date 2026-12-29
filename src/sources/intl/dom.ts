import { collapsedVisibleText, findAll, type DomElement } from '../us/html.js';
import type { IntlPage } from './product-page.js';

/** Visible text of the matching elements; null when there are none or they differ. */
export function shownText(page: IntlPage, match: (el: DomElement) => boolean): string | null {
  const texts = [...new Set(findAll(page.document, match).map((el) => collapsedVisibleText(el)))];
  return texts.length === 1 && texts[0] ? texts[0] : null;
}
