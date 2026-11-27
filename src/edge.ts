/**
 * Rez (rezjs/edge) — Strict Edge / Cloudflare Workers / Vercel Edge Entrypoint.
 *
 * 100% pure Web Standards: zero node:fs, zero node:path, zero node:child_process.
 */

import { Rez as CoreRez, RezOptions } from "./core.js";

export class Rez extends CoreRez {
  constructor(options: RezOptions = {}) {
    super(options);
  }
}

export type { RezOptions, AutoDataOpsOptions, IngestOptions, RezRuntimeAdapter } from "./core.js";

export const AutoDataOps = Rez;
export const Resilient = Rez;

export const rez = new Rez();
export const resilient = rez;

// Re-export pure Web-Standards submodules only
export * from "./models.js";
export * from "./contracts.js";
export * from "./catalog-memory.js";
export * from "./sandbox.js";
export * from "./git-ops.js";
export * from "./ai-engine.js";
export * from "./config.js";
export * from "./parsers.js";
export * from "./docs-fetcher.js";
