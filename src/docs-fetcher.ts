/**
 * Pure Web-Standards documentation & changelog fetcher for Rez (rezjs).
 * Zero node:* dependencies — works identically in Node.js, Bun, and Cloudflare Workers.
 */

import { NodeHtmlMarkdown } from "node-html-markdown";

export interface DocsResolverContext {
  source: string;
  schemaName: string;
  inputFormat: string;
  validationError?: string;
}

export type DocsResolver = (
  ctx: DocsResolverContext
) => Promise<string | undefined> | string | undefined;

export interface FetchDocsOptions {
  docsUrl?: string | string[];
  resolveDocs?: DocsResolver;
  context: DocsResolverContext;
  maxChars?: number;
  timeoutMs?: number;
}

const DEFAULT_MAX_CHARS = 12_000;
const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * Fetches documentation or changelog content from `docsUrl` (or a custom `resolveDocs` hook),
 * converting HTML responses to clean Markdown via `node-html-markdown`.
 * Fails gracefully so a flaky docs endpoint never blocks self-healing.
 */
export async function fetchDocsContext(
  options: FetchDocsOptions
): Promise<string | undefined> {
  const {
    docsUrl,
    resolveDocs,
    context,
    maxChars = DEFAULT_MAX_CHARS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;

  const sections: string[] = [];

  if (resolveDocs) {
    try {
      const custom = await resolveDocs(context);
      if (custom && custom.trim()) {
        sections.push(custom.trim());
      }
    } catch {
      // Custom resolver failure should not abort healing
    }
  }

  const urls = Array.isArray(docsUrl) ? docsUrl : docsUrl ? [docsUrl] : [];

  for (const url of urls) {
    if (!url || typeof fetch !== "function") continue;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(url, {
        method: "GET",
        headers: {
          Accept: "text/markdown, text/plain, application/json, text/html;q=0.9, */*;q=0.8",
        },
        signal: controller.signal,
      });

      if (!res.ok) continue;

      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      const rawBody = await res.text();
      if (!rawBody.trim()) continue;

      const isHtml =
        contentType.includes("text/html") ||
        contentType.includes("application/xhtml+xml") ||
        /^\s*<!doctype\s+html|^\s*<html/i.test(rawBody);

      const text = isHtml ? NodeHtmlMarkdown.translate(rawBody) : rawBody;
      const trimmed = text.trim();
      if (trimmed) {
        sections.push(`Source (${url}):\n${trimmed}`);
      }
    } catch {
      // Network/timeout failure should not abort healing
    } finally {
      clearTimeout(timer);
    }
  }

  if (sections.length === 0) return undefined;

  const combined = sections.join("\n\n---\n\n");
  if (combined.length <= maxChars) return combined;
  return combined.slice(0, maxChars) + "\n\n[...truncated]";
}
