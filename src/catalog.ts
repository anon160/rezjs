import * as fs from "node:fs";
import * as path from "node:path";

export interface BasePatchCatalog {
  getPatch(sourceId: string): string | null;
  savePatch(sourceId: string, patchCode: string): number;
  getPatchVersion(sourceId: string): number | null;
  clear(): void;
  getSources?(): string[];
}

/**
 * Universal in-memory patch catalog.
 * Zero filesystem, zero database, sub-millisecond hot-patching.
 * Ideal for Cloudflare Workers, Vercel Edge, AWS Lambda, and testing.
 */
export class MemoryPatchCatalog implements BasePatchCatalog {
  private patches = new Map<string, string>();
  private versions = new Map<string, number>();

  constructor(initialPatches?: Record<string, string>) {
    if (initialPatches) {
      for (const [source, code] of Object.entries(initialPatches)) {
        this.savePatch(source, code);
      }
    }
  }

  public getPatch(sourceId: string): string | null {
    return this.patches.get(sourceId) ?? null;
  }

  public savePatch(sourceId: string, patchCode: string): number {
    const currentVersion = this.versions.get(sourceId) ?? 0;
    const newVersion = currentVersion + 1;
    this.patches.set(sourceId, patchCode);
    this.versions.set(sourceId, newVersion);
    return newVersion;
  }

  public getPatchVersion(sourceId: string): number | null {
    return this.versions.get(sourceId) ?? null;
  }

  public getSources(): string[] {
    return Array.from(this.patches.keys());
  }

  public clear(): void {
    this.patches.clear();
    this.versions.clear();
  }
}

/**
 * Resilient GitOps filesystem patch catalog.
 * Reads and writes versioned patch files (e.g. `patches/patch_<source>_v<version>.ts`).
 * Gracefully falls back to memory cache if running in read-only / edge environments.
 */
export class FilePatchCatalog implements BasePatchCatalog {
  private patchesDir: string;
  private memoryCache = new Map<string, { code: string; version: number }>();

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
    this.memoryCache.clear();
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

          const existing = this.memoryCache.get(sourceId);
          if (!existing || version > existing.version) {
            this.memoryCache.set(sourceId, { code, version });
          }
        }
      }
    } catch {
      // Disk read unavailable (e.g. edge isolate)
    }
  }

  public getPatch(sourceId: string): string | null {
    this.reloadFromDisk();
    const cleanId = this.sanitize(sourceId);
    return this.memoryCache.get(cleanId)?.code ?? null;
  }

  public savePatch(sourceId: string, patchCode: string): number {
    const cleanId = this.sanitize(sourceId);
    const currentVer = this.memoryCache.get(cleanId)?.version ?? 0;
    const newVer = currentVer + 1;

    try {
      const filename = `patch_${cleanId}_v${newVer}.ts`;
      const filepath = path.join(this.patchesDir, filename);
      fs.writeFileSync(filepath, patchCode, "utf-8");
    } catch {
      // In read-only or edge environment, memory cache is maintained
    }

    this.memoryCache.set(cleanId, { code: patchCode, version: newVer });
    return newVer;
  }

  public getPatchVersion(sourceId: string): number | null {
    const cleanId = this.sanitize(sourceId);
    return this.memoryCache.get(cleanId)?.version ?? null;
  }

  public getSources(): string[] {
    return Array.from(this.memoryCache.keys());
  }

  public clear(): void {
    this.memoryCache.clear();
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
