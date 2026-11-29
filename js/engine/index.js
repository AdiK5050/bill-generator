// Public API of the reusable bill engine.
// No app UI dependencies. Requires DOMPurify as a global for sanitizeTemplate.
export { sanitizeTemplate, sanitizeCss, TemplateError, MAX_TEMPLATE_BYTES, BILL_CSP } from './sanitizer.js';
export { parseTemplate, parsePageSize } from './parser.js';
export { renderBill } from './renderer.js';
export { computeTotals, buildDisplayData } from './calc.js';
export * from './format.js';
export { SECTIONS, FIELD_TYPES, inferType, inferSection, makeLabel } from './fields.js';

import { sanitizeTemplate, BILL_CSP as CSP } from './sanitizer.js';
import { parseTemplate, parsePageSize as readPageSize } from './parser.js';

/** Convenience: run the security pipeline and parse in one step. */
export function loadTemplate(rawHtml) {
  const safe = sanitizeTemplate(rawHtml);
  const parsed = parseTemplate(safe.html, safe.meta);
  return { ...safe, parsed };
}

/**
 * Prepare a finished bill, stored exactly as it was issued, for showing and printing again.
 * Stored copies can come from sync or another device, so they go through the security
 * pipeline again and get the bill CSP back. Returns { html, pageSize }.
 */
export function loadFinalBill(renderedHtml) {
  const safe = sanitizeTemplate(renderedHtml);
  const doc = new DOMParser().parseFromString(safe.html, 'text/html');
  const csp = doc.createElement('meta');
  csp.setAttribute('http-equiv', 'Content-Security-Policy');
  csp.setAttribute('content', CSP);
  doc.head.prepend(csp);
  const css = Array.from(doc.querySelectorAll('style'), (s) => s.textContent).join('\n');
  return { html: '<!DOCTYPE html>\n' + doc.documentElement.outerHTML, pageSize: readPageSize(css) };
}
