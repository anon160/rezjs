import { describe, it, expect, vi, afterEach } from "vitest";
import { fetchDocsContext } from "../src/index.js";

describe("Vendor Docs & Changelog Fetcher", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("should fetch HTML docs and convert them to clean Markdown", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        `<!doctype html><html><body><h1>API v2 Changelog</h1><p>Renamed <code>weight</code> to <code>weight_lbs</code>.</p></body></html>`,
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }
      )
    ) as any;

    const docs = await fetchDocsContext({
      docsUrl: "https://vendor.example.com/changelog",
      context: { source: "vendor_a", schemaName: "Shipment", inputFormat: "json" },
    });

    expect(docs).toContain("Source (https://vendor.example.com/changelog):");
    expect(docs).toContain("API v2 Changelog");
    expect(docs).toContain("`weight_lbs`");
    expect(docs).not.toContain("<h1>");
  });

  it("should fetch plain text / markdown docs directly without HTML conversion", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(`# Release 2.1\n- status enum changed from OK to DELIVERED`, {
        status: 200,
        headers: { "content-type": "text/markdown" },
      })
    ) as any;

    const docs = await fetchDocsContext({
      docsUrl: "https://vendor.example.com/CHANGELOG.md",
      context: { source: "vendor_b", schemaName: "Shipment", inputFormat: "json" },
    });

    expect(docs).toContain("# Release 2.1");
    expect(docs).toContain("DELIVERED");
  });

  it("should support custom resolveDocs hooks and fail gracefully on HTTP/network errors", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("Network down")) as any;

    const docs = await fetchDocsContext({
      docsUrl: "https://unreachable.example.com/docs",
      resolveDocs: async ({ source }) => `Custom docs for ${source}: unit is lbs`,
      context: { source: "vendor_c", schemaName: "Shipment", inputFormat: "csv" },
    });

    expect(docs).toBe("Custom docs for vendor_c: unit is lbs");
  });

  it("should truncate oversized documentation to maxChars", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response("A".repeat(500), {
        status: 200,
        headers: { "content-type": "text/plain" },
      })
    ) as any;

    const docs = await fetchDocsContext({
      docsUrl: "https://vendor.example.com/huge.txt",
      context: { source: "vendor_d", schemaName: "Shipment", inputFormat: "json" },
      maxChars: 100,
    });

    expect(docs).toBeDefined();
    expect(docs!.length).toBeLessThanOrEqual(120);
    expect(docs).toContain("[...truncated]");
  });
});
