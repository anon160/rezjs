/**
 * Rez (rezjs) — Universal Pure TypeScript AI-Native Data Resilience & Schema Drift Engine.
 *
 * Single unified architecture for Node.js, Bun, Cloudflare Workers, Vercel Edge, AWS Lambda.
 * Intercepts schema drift, sandboxes AI patches in WebAssembly QuickJS (<1ms),
 * and enforces Git as the mandatory versioned patch ledger & review system.
 */

import * as path from "node:path";
import { IngestionResult } from "./models.js";
import { validatePayload, extractFieldSpecs } from "./contracts.js";
import { BasePatchCatalog, MemoryPatchCatalog, createDefaultCatalog } from "./catalog.js";
import { executePatch } from "./sandbox.js";
import { createGitReviewBranch, isGitRepository } from "./git-review.js";
import { runSelfHealingAgent } from "./ai-engine.js";
import { RezConfig, ModelConfig, ContractDefinition, defineConfig, loadConfig } from "./config.js";

export interface RezOptions {
  config?: RezConfig;
  schema?: string;
  fieldSpecs?: Record<string, string>;
  contract?: ContractDefinition;
  contracts?: Record<string, ContractDefinition>;
  catalog?: BasePatchCatalog;
  patches?: Record<string, string>;
  repoDir?: string;
  patchDir?: string;
  baseBranch?: string;
  autoPush?: boolean;
  createPullRequest?: boolean;
  gitToken?: string;
  gitRepository?: string;
  model?: ModelConfig | string;
}

export type AutoDataOpsOptions = RezOptions;

export interface IngestOptions<T = any> {
  source: string;
  payload: Record<string, any>;
  schema?: string | ContractDefinition;
  model?: ModelConfig | string;
}

export class Rez {
  public defaultSchemaName: string;
  public repoDir: string;
  public patchDir: string;
  public baseBranch: string;
  public autoPush: boolean;
  public createPullRequest: boolean;
  public gitToken?: string;
  public gitRepository?: string;
  public modelConfig?: ModelConfig | string;
  public catalog: BasePatchCatalog;
  private contracts = new Map<string, ContractDefinition>();

  constructor(options: RezOptions = {}) {
    const cwd = typeof process !== "undefined" && process.cwd ? process.cwd() : "/";
    this.repoDir = path.resolve(options.repoDir || options.config?.git?.repoDir || cwd);
    this.patchDir = options.patchDir || options.config?.git?.patchDir || "patches";
    this.baseBranch = options.baseBranch || options.config?.git?.baseBranch || "main";
    this.modelConfig = options.model ?? options.config?.model;
    this.defaultSchemaName = options.schema || "DefaultContract";

    // Resolve Git credentials (env variables or explicit config)
    this.gitToken =
      options.gitToken ||
      options.config?.git?.token ||
      (typeof process !== "undefined" ? process.env?.GITHUB_TOKEN : undefined);

    this.gitRepository =
      options.gitRepository ||
      options.config?.git?.repo ||
      options.config?.git?.repository ||
      (typeof process !== "undefined" ? process.env?.GITHUB_REPOSITORY : undefined);

    this.autoPush =
      options.autoPush ??
      options.config?.git?.autoPush ??
      Boolean(this.gitToken && this.gitRepository);

    this.createPullRequest =
      options.createPullRequest ?? options.config?.git?.createPullRequest ?? true;

    // Register user-defined contracts from options and config
    if (options.config?.contracts) {
      for (const [name, contract] of Object.entries(options.config.contracts)) {
        this.contracts.set(name, contract);
      }
    }
    if (options.contracts) {
      for (const [name, contract] of Object.entries(options.contracts)) {
        this.contracts.set(name, contract);
      }
    }
    if (options.fieldSpecs) {
      this.contracts.set(this.defaultSchemaName, options.fieldSpecs);
    }
    if (options.contract) {
      this.contracts.set(this.defaultSchemaName, options.contract);
    }

    // Initialize patch catalog: explicit catalog > pre-seeded patches > universal runtime default
    if (options.catalog) {
      this.catalog = options.catalog;
    } else if (options.patches) {
      this.catalog = new MemoryPatchCatalog(options.patches);
    } else {
      this.catalog = createDefaultCatalog(this.repoDir, this.patchDir);
    }
  }

  public get schemaName(): string {
    return this.defaultSchemaName;
  }

  public get fieldSpecs(): Record<string, string> {
    const contract = this.contracts.get(this.defaultSchemaName);
    return contract ? extractFieldSpecs(contract) : {};
  }

  /**
   * Registers a user-defined schema contract (Zod object or field specification mapping).
   */
  public registerContract(name: string, contract: ContractDefinition): this {
    this.contracts.set(name, contract);
    return this;
  }

  /**
   * Retrieves a registered contract by name.
   */
  public getContract(name: string): ContractDefinition | undefined {
    return this.contracts.get(name);
  }

  /**
   * Directly registers an approved patch in the active catalog (e.g. for serverless edge workers).
   */
  public registerPatch(sourceId: string, patchCode: string): this {
    this.catalog.savePatch(sourceId, patchCode);
    return this;
  }

  /**
   * Checks whether GitOps review is available via remote GitHub credentials or local Git repository.
   */
  public async hasGitLedger(): Promise<boolean> {
    if (this.gitToken && this.gitRepository && this.gitRepository.includes("/")) {
      return true;
    }
    return await isGitRepository(this.repoDir);
  }

  /**
   * Verifies that GitOps ledger access is available.
   * Throws an error if neither local Git repository nor remote Git credentials are configured.
   */
  public async ensureGitRepository(): Promise<void> {
    const hasAccess = await this.hasGitLedger();
    if (!hasAccess) {
      throw new Error(
        `[rez] Git repository is mandatory (or configure remote GitOps connection via GITHUB_TOKEN & GITHUB_REPOSITORY). Rez uses Git as its versioned patch ledger and review system. Please either initialize a local git repository ('git init') or configure remote GitOps credentials.`
      );
    }
  }

  /**
   * Primary developer ingestion API:
   * Validates payload -> Checks Git patch catalog -> Sandboxes patch in WASM -> Synthesizes & Git-commits on drift.
   */
  public async ingest<T = any>(options: IngestOptions<T>): Promise<IngestionResult<T>> {
    const { source, payload, schema, model } = options;

    // 1. Mandatory GitOps ledger check
    await this.ensureGitRepository();

    // 2. Resolve contract & field specifications
    let contractToUse: ContractDefinition;
    let schemaName: string;

    if (typeof schema === "string") {
      schemaName = schema;
      const found = this.contracts.get(schema);
      if (!found) {
        throw new Error(
          `[rez] Contract "${schema}" is not registered. Define it in rez.config.ts or call registerContract().`
        );
      }
      contractToUse = found;
    } else if (schema) {
      schemaName = "CustomContract";
      contractToUse = schema;
    } else {
      schemaName = this.defaultSchemaName;
      const found = this.contracts.get(this.defaultSchemaName);
      if (!found) {
        throw new Error(
          `[rez] Default contract "${this.defaultSchemaName}" is not registered. Provide a contract in config or options.`
        );
      }
      contractToUse = found;
    }

    const fieldSpecs = extractFieldSpecs(contractToUse);

    // 3. Fast-Path: Check active patch catalog in Git repository (<0.1ms)
    const activePatch = this.catalog.getPatch(source);
    const patchVer = this.catalog.getPatchVersion(source);

    if (activePatch) {
      const patchExec = await executePatch<T>(activePatch, payload, contractToUse);
      if (patchExec.success && patchExec.data !== undefined) {
        return new IngestionResult<T>({
          status: "SUCCESS",
          driftDetected: false,
          data: patchExec.data,
          sourceId: source,
          schemaName,
          patchVersion: patchVer ?? undefined,
        });
      }
    }

    // 4. Baseline: Validate payload directly against contract
    const validation = validatePayload<T>(payload, contractToUse);
    if (validation.isValid && validation.data !== undefined) {
      return new IngestionResult<T>({
        status: "SUCCESS",
        driftDetected: false,
        data: validation.data,
        sourceId: source,
        schemaName,
      });
    }

    // 5. Drift Interception: Synthesize patch using AI engine
    const healing = await runSelfHealingAgent({
      brokenPayload: payload,
      fieldSpecs,
      schemaName,
      validationError: validation.error,
      modelOverride: model || this.modelConfig,
    });

    if (!healing.success || !healing.patchCode) {
      return new IngestionResult<T>({
        status: "HEALING_FAILED",
        driftDetected: true,
        sourceId: source,
        schemaName,
        error: `AI self-healing failed: ${healing.logs}`,
      });
    }

    // 6. Verify synthesized patch in WebAssembly QuickJS isolate sandbox (<1ms)
    const testExec = await executePatch<T>(healing.patchCode, payload, contractToUse);
    if (!testExec.success || testExec.data === undefined) {
      return new IngestionResult<T>({
        status: "HEALING_FAILED",
        driftDetected: true,
        sourceId: source,
        schemaName,
        error: `Generated patch failed sandbox verification: ${testExec.error}`,
      });
    }

    // 7. Universal GitOps Review: Create isolated review branch & commit via GitHub REST API or local git
    const nextVer = (this.catalog.getPatchVersion(source) || 0) + 1;
    const gitInfo = await createGitReviewBranch({
      sourceId: source,
      schemaName,
      patchCode: healing.patchCode,
      version: nextVer,
      repoDir: this.repoDir,
      pushRemote: this.autoPush,
      baseBranch: this.baseBranch,
      gitToken: this.gitToken,
      gitRepository: this.gitRepository,
      validationError: validation.error,
      customCommitMsg: healing.patchResult?.commitMessage,
      customPrBody: healing.patchResult?.prSummary,
    });

    // 8. Payload Quarantine: Git review is mandatory; unmerged patches are quarantined awaiting PR merge
    return new IngestionResult<T>({
      status: "PENDING_GIT_REVIEW",
      driftDetected: true,
      data: null,
      sourceId: source,
      schemaName,
      patchCode: healing.patchCode,
      patchVersion: nextVer,
      reviewBranch: gitInfo.branchName,
      prDetails: gitInfo,
      error: `Schema drift intercepted. Verified patch committed to Git review branch '${gitInfo.branchName}'. Quarantined awaiting human PR review and merge.`,
    });
  }

  public static defineConfig = defineConfig;
  public static loadConfig = loadConfig;
}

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
