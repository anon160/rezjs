export interface BasePatchCatalog {
  getPatch(sourceId: string): string | null;
  savePatch(sourceId: string, patchCode: string): number;
  getPatchVersion(sourceId: string): number | null;
  clear(): void;
  getSources?(): string[];
  listPatchVersions?(sourceId: string): number[];
  rollbackPatch?(sourceId: string, targetVersion?: number): number | null;
}

/**
 * Universal in-memory patch catalog with full version history & rollback support.
 * Zero filesystem, zero database, sub-millisecond hot-patching.
 * Ideal for Cloudflare Workers, Vercel Edge, AWS Lambda, and testing.
 */
export class MemoryPatchCatalog implements BasePatchCatalog {
  private history = new Map<string, Map<number, string>>();
  private activeVersions = new Map<string, number>();

  constructor(initialPatches?: Record<string, string>) {
    if (initialPatches) {
      for (const [source, code] of Object.entries(initialPatches)) {
        this.savePatch(source, code);
      }
    }
  }

  public getPatch(sourceId: string): string | null {
    const activeVer = this.activeVersions.get(sourceId);
    if (activeVer === undefined) return null;
    return this.history.get(sourceId)?.get(activeVer) ?? null;
  }

  public savePatch(sourceId: string, patchCode: string): number {
    let versionsMap = this.history.get(sourceId);
    if (!versionsMap) {
      versionsMap = new Map<number, string>();
      this.history.set(sourceId, versionsMap);
    }
    const maxExisting = versionsMap.size > 0 ? Math.max(...versionsMap.keys()) : 0;
    const newVersion = maxExisting + 1;
    versionsMap.set(newVersion, patchCode);
    this.activeVersions.set(sourceId, newVersion);
    return newVersion;
  }

  public getPatchVersion(sourceId: string): number | null {
    return this.activeVersions.get(sourceId) ?? null;
  }

  public listPatchVersions(sourceId: string): number[] {
    const versionsMap = this.history.get(sourceId);
    if (!versionsMap) return [];
    return Array.from(versionsMap.keys()).sort((a, b) => a - b);
  }

  public rollbackPatch(sourceId: string, targetVersion?: number): number | null {
    const versionsMap = this.history.get(sourceId);
    const currentVer = this.activeVersions.get(sourceId);
    if (!versionsMap || currentVer === undefined) return null;

    if (targetVersion !== undefined) {
      if (!versionsMap.has(targetVersion)) return null;
      this.activeVersions.set(sourceId, targetVersion);
      return targetVersion;
    }

    const earlierVersions = Array.from(versionsMap.keys())
      .filter((v) => v < currentVer)
      .sort((a, b) => b - a);

    if (earlierVersions.length === 0) return null;
    const prevVer = earlierVersions[0];
    this.activeVersions.set(sourceId, prevVer);
    return prevVer;
  }

  public getSources(): string[] {
    return Array.from(this.history.keys());
  }

  public clear(): void {
    this.history.clear();
    this.activeVersions.clear();
  }
}
