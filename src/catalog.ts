import * as fs from "node:fs";
import * as path from "node:path";
import { BasePatchCatalog, MemoryPatchCatalog } from "./catalog-memory.js";

export type { BasePatchCatalog } from "./catalog-memory.js";
export { MemoryPatchCatalog } from "./catalog-memory.js";

/**
 * Resilient GitOps filesystem patch catalog with version history & rollback support.
 * Reads and writes versioned patch files (e.g. `patches/patch_<source>_v<version>.js`).
 * Gracefully falls back to memory cache if running in read-only / edge environments.
 */
export class FilePatchCatalog implements BasePatchCatalog {
  private patchesDir: string;
  private history = new Map<string, Map<number, string>>();
  private activeVersions = new Map<string, number>();

  constructor(patchesDir?: string) {
    this.patchesDir = patchesDir ? path.resolve(patchesDir) : path.resolve(process.cwd(), "patches");
    try {
      if (typeof fs !== "undefined" && typeof fs.mkdirSync === "function") {
        fs.mkdirSync(this.patchesDir, { recursive: true });
      }
    } catch {
      // Ignored in read-only or edge environments
    }
    this.reloadFromDisk();
  }

  private sanitize(name: string): string {
    return name.replace(/[^a-zA-Z0-9_-]/g, "_").toLowerCase();
  }

  public reloadFromDisk(): void {
    const previousActive = new Map(this.activeVersions);
    this.history.clear();
    this.activeVersions.clear();

    try {
      if (!fs.existsSync(this.patchesDir)) return;

      const files = fs.readdirSync(this.patchesDir);

      for (const file of files) {
        let sourceId: string | undefined;
        let version: number | undefined;

        const patchMatch = file.match(/^patch_(.+)_v(\d+)\.(?:ts|js)$/);
        if (patchMatch) {
          sourceId = this.sanitize(patchMatch[1]);
          version = parseInt(patchMatch[2], 10);
        } else {
          const schemaMatch = file.match(/^[a-zA-Z0-9]+_(.+)_v(\d+)\.(?:ts|js)$/);
          if (schemaMatch) {
            sourceId = this.sanitize(schemaMatch[1]);
            version = parseInt(schemaMatch[2], 10);
          }
        }

        if (sourceId && version !== undefined) {
          const fullPath = path.join(this.patchesDir, file);
          const code = fs.readFileSync(fullPath, "utf-8");

          let versionsMap = this.history.get(sourceId);
          if (!versionsMap) {
            versionsMap = new Map<number, string>();
            this.history.set(sourceId, versionsMap);
          }
          versionsMap.set(version, code);

          const currentActive = this.activeVersions.get(sourceId);
          if (currentActive === undefined || version > currentActive) {
            this.activeVersions.set(sourceId, version);
          }
        }
      }

      // Preserve explicit rollback pointers if still valid on disk
      for (const [sourceId, pinnedVer] of previousActive.entries()) {
        if (this.history.get(sourceId)?.has(pinnedVer)) {
          this.activeVersions.set(sourceId, pinnedVer);
        }
      }
    } catch {
      // Disk read unavailable (e.g. edge isolate)
    }
  }

  public getPatch(sourceId: string): string | null {
    this.reloadFromDisk();
    const cleanId = this.sanitize(sourceId);
    const activeVer = this.activeVersions.get(cleanId);
    if (activeVer === undefined) return null;
    return this.history.get(cleanId)?.get(activeVer) ?? null;
  }

  public savePatch(sourceId: string, patchCode: string): number {
    const cleanId = this.sanitize(sourceId);
    let versionsMap = this.history.get(cleanId);
    if (!versionsMap) {
      versionsMap = new Map<number, string>();
      this.history.set(cleanId, versionsMap);
    }
    const maxVer = versionsMap.size > 0 ? Math.max(...versionsMap.keys()) : 0;
    const newVer = maxVer + 1;

    try {
      const filename = `patch_${cleanId}_v${newVer}.js`;
      const filepath = path.join(this.patchesDir, filename);
      fs.writeFileSync(filepath, patchCode, "utf-8");
    } catch {
      // In read-only or edge environment, memory cache is maintained
    }

    versionsMap.set(newVer, patchCode);
    this.activeVersions.set(cleanId, newVer);
    return newVer;
  }

  public getPatchVersion(sourceId: string): number | null {
    const cleanId = this.sanitize(sourceId);
    return this.activeVersions.get(cleanId) ?? null;
  }

  public listPatchVersions(sourceId: string): number[] {
    this.reloadFromDisk();
    const cleanId = this.sanitize(sourceId);
    const versionsMap = this.history.get(cleanId);
    if (!versionsMap) return [];
    return Array.from(versionsMap.keys()).sort((a, b) => a - b);
  }

  public rollbackPatch(sourceId: string, targetVersion?: number): number | null {
    this.reloadFromDisk();
    const cleanId = this.sanitize(sourceId);
    const versionsMap = this.history.get(cleanId);
    const currentVer = this.activeVersions.get(cleanId);
    if (!versionsMap || currentVer === undefined) return null;

    if (targetVersion !== undefined) {
      if (!versionsMap.has(targetVersion)) return null;
      this.activeVersions.set(cleanId, targetVersion);
      return targetVersion;
    }

    const earlierVersions = Array.from(versionsMap.keys())
      .filter((v) => v < currentVer)
      .sort((a, b) => b - a);

    if (earlierVersions.length === 0) return null;
    const prevVer = earlierVersions[0];
    this.activeVersions.set(cleanId, prevVer);
    return prevVer;
  }

  public getSources(): string[] {
    return Array.from(this.history.keys());
  }

  public clear(): void {
    this.history.clear();
    this.activeVersions.clear();
    try {
      if (fs.existsSync(this.patchesDir)) {
        const files = fs.readdirSync(this.patchesDir);
        for (const file of files) {
          if (file.startsWith("patch_")) {
            fs.unlinkSync(path.join(this.patchesDir, file));
          }
        }
      }
    } catch {
      // Ignored
    }
  }
}

/**
 * Creates the appropriate catalog automatically based on runtime capabilities.
 */
export function createDefaultCatalog(repoDir?: string, patchDir: string = "patches"): BasePatchCatalog {
  try {
    if (typeof fs !== "undefined" && typeof fs.existsSync === "function") {
      const root = repoDir ? path.resolve(repoDir) : process.cwd();
      return new FilePatchCatalog(path.join(root, patchDir));
    }
  } catch {
    // Edge runtime fallback
  }
  return new MemoryPatchCatalog();
}
