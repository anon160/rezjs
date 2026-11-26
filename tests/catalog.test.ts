import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { MemoryPatchCatalog, FilePatchCatalog } from "../src/catalog.js";

describe("Patch Catalogs", () => {
  it("MemoryPatchCatalog should store and retrieve patches with version increments", () => {
    const catalog = new MemoryPatchCatalog();
    expect(catalog.getPatch("vendor_a")).toBeNull();

    const v1 = catalog.savePatch("vendor_a", "function transform(raw) { return raw; }");
    expect(v1).toBe(1);
    expect(catalog.getPatch("vendor_a")).toBe("function transform(raw) { return raw; }");
    expect(catalog.getPatchVersion("vendor_a")).toBe(1);

    const v2 = catalog.savePatch("vendor_a", "function transform(raw) { return { a: 1 }; }");
    expect(v2).toBe(2);
    expect(catalog.getPatchVersion("vendor_a")).toBe(2);
    expect(catalog.listPatchVersions("vendor_a")).toEqual([1, 2]);

    // Rollback to v1
    const rolledBack = catalog.rollbackPatch("vendor_a");
    expect(rolledBack).toBe(1);
    expect(catalog.getPatchVersion("vendor_a")).toBe(1);
    expect(catalog.getPatch("vendor_a")).toBe("function transform(raw) { return raw; }");

    // Rollback past v1 returns null
    expect(catalog.rollbackPatch("vendor_a")).toBeNull();

    catalog.clear();
    expect(catalog.getPatch("vendor_a")).toBeNull();
  });

  describe("FilePatchCatalog", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autodataops-test-"));
    });

    afterEach(() => {
      if (fs.existsSync(tmpDir)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("should write, reload, and rollback patch files from disk", () => {
      const catalog = new FilePatchCatalog(tmpDir);
      const patchV1 = "function transform(raw) { return { patched: 1 }; }";
      const patchV2 = "function transform(raw) { return { patched: 2 }; }";

      const v1 = catalog.savePatch("feed_x", patchV1);
      expect(v1).toBe(1);

      const expectedFile = path.join(tmpDir, "patch_feed_x_v1.js");
      expect(fs.existsSync(expectedFile)).toBe(true);

      const v2 = catalog.savePatch("feed_x", patchV2);
      expect(v2).toBe(2);

      // Verify a new catalog instance pointing to the same folder reloads from disk
      const reloadedCatalog = new FilePatchCatalog(tmpDir);
      expect(reloadedCatalog.getPatch("feed_x")).toBe(patchV2);
      expect(reloadedCatalog.getPatchVersion("feed_x")).toBe(2);
      expect(reloadedCatalog.listPatchVersions("feed_x")).toEqual([1, 2]);

      const rolled = reloadedCatalog.rollbackPatch("feed_x", 1);
      expect(rolled).toBe(1);
      expect(reloadedCatalog.getPatch("feed_x")).toBe(patchV1);
    });
  });
});
