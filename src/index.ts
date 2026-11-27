/**
 * Rez (rezjs) — Universal Pure TypeScript AI-Native Data Resilience & Schema Drift Engine.
 *
 * Node.js / Bun / Universal Entrypoint (with local filesystem & local Git support).
 */

import * as path from "node:path";
import { Rez as CoreRez, RezOptions, RezRuntimeAdapter } from "./core.js";
import { createDefaultCatalog } from "./catalog.js";
import { createGitReviewBranch, isGitRepository } from "./git-review.js";

const NODE_RUNTIME_ADAPTER: RezRuntimeAdapter = {
  createDefaultCatalog: (repoDir: string, patchDir: string) => createDefaultCatalog(repoDir, patchDir),
  isLocalGitRepo: (repoDir: string) => isGitRepository(repoDir),
  createGitReviewBranch,
  resolveRepoDir: (dir?: string) => {
    const cwd = typeof process !== "undefined" && process.cwd ? process.cwd() : "/";
    return path.resolve(dir || cwd);
  },
};

export class Rez extends CoreRez {
  constructor(options: RezOptions = {}) {
    super(options, NODE_RUNTIME_ADAPTER);
  }
}

export type { RezOptions, AutoDataOpsOptions, IngestOptions, RezRuntimeAdapter } from "./core.js";

// Aliases for backwards compatibility
export const AutoDataOps = Rez;
export const Resilient = Rez;

// Default singleton instance ready for immediate import
export const rez = new Rez();
export const resilient = rez;

// Re-export submodules
export * from "./models.js";
export * from "./contracts.js";
export * from "./catalog.js";
export * from "./sandbox.js";
export * from "./git-review.js";
export * from "./ai-engine.js";
export * from "./config.js";
export * from "./parsers.js";
export * from "./docs-fetcher.js";
