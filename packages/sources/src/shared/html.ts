import * as cheerio from 'cheerio';
import type { CheerioAPI } from 'cheerio';
import { assertUrlAllowed, isLoopbackHostname, normalizeHostname } from './http.js';

export type { CheerioAPI } from 'cheerio';

export interface LoadHtmlOptions {
  xml?: boolean;
  /** Maximum HTML character length accepted (default: 4 MiB chars). */
  maxChars?: number;
}

const DEFAULT_MAX_HTML_CHARS = 4 * 1024 * 1024;

/**
 * Loads an HTML (or XML) string using pure-JS cheerio with a defensive size cap.
 */
export function loadHtml(html: string, options: LoadHtmlOptions = {}): CheerioAPI {
  if (typeof html !== 'string') {
    throw new Error('HTML 内容必须是字符串');
  }
  const maxChars = options.maxChars ?? DEFAULT_MAX_HTML_CHARS;
  if (html.length > maxChars) {
    throw new Error(`HTML 体积超过解析上限（${maxChars} 字符）`);
  }
  return cheerio.load(html, {
    xml: options.xml ?? false,
  });
}

/**
 * Collapses whitespace, NBSP, and zero-width characters into clean trimmed text.
 */
export function cleanText(raw: string | null | undefined): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[\u00a0\s]+/g, ' ')
    .trim();
}

export interface ResolveSafeUrlOptions {
  /** Optional explicit host allowlist. */
  allowedHosts?: readonly string[];
  /** Allow loopback http: strictly for offline tests. */
  allowLoopbackForTests?: boolean;
}

/**
 * Resolves a relative or absolute href against baseUrl safely:
 * - Rejects javascript:, data:, vbscript:, file:, mailto:, credentials in URL
 * - Enforces https: (or loopback http: only when allowLoopbackForTests is true)
 * - If allowedHosts is provided, enforces exact host membership
 * Returns normalized URL string or null if invalid/disallowed.
 */
export function resolveSafeUrl(
  rawHref: string | null | undefined,
  baseUrl: string,
  allowedHosts?: readonly string[],
  options?: Omit<ResolveSafeUrlOptions, 'allowedHosts'>,
): string | null {
  if (typeof rawHref !== 'string') {
    return null;
  }
  const trimmed = rawHref.trim();
  if (trimmed.length === 0 || trimmed.startsWith('#')) {
    return null;
  }
  if (/^(?:javascript|data|vbscript|file|mailto|tel|blob):/i.test(trimmed)) {
    return null;
  }

  let resolved: URL;
  try {
    resolved = new URL(trimmed, baseUrl);
  } catch {
    return null;
  }

  if (resolved.username || resolved.password) {
    return null;
  }

  const allowLoopback = options?.allowLoopbackForTests === true;
  if (allowedHosts && allowedHosts.length > 0) {
    try {
      const checked = assertUrlAllowed(resolved, allowedHosts, {
        allowLoopbackForTests: allowLoopback,
      });
      return checked.toString();
    } catch {
      return null;
    }
  }

  if (resolved.protocol === 'https:') {
    return resolved.toString();
  }
  if (
    resolved.protocol === 'http:' &&
    allowLoopback &&
    isLoopbackHostname(normalizeHostname(resolved.hostname))
  ) {
    return resolved.toString();
  }
  return null;
}

/**
 * Checks whether at least one expected container selector exists in the parsed document.
 * Useful for distinguishing a valid empty list from a changed/broken page structure.
 */
export function hasAnySelector(
  $: CheerioAPI,
  selectors: readonly string[],
): boolean {
  for (const selector of selectors) {
    if ($(selector).length > 0) {
      return true;
    }
  }
  return false;
}
