/**
 * Rez (rezjs) — Core Universal Engine (100% Web Standards, zero node:* dependencies).
 */

import type { QuickJSWASMModule } from "quickjs-emscripten";
import { IngestionResult, PullRequestDetails } from "./models.js";
import { validatePayload, extractFieldSpecs } from "./contracts.js";
import { BasePatchCatalog, MemoryPatchCatalog } from "./catalog-memory.js";
import { executePatch } from "./sandbox.js";
import {
  CreateGitReviewBranchOptions,
  GitReviewResult,
  createRemoteGitReviewBranch,
  findOpenReviewPr,
} from "./git-ops.js";
import { runSelfHealingAgent } from "./ai-engine.js";
import { RezConfig, ModelConfig, ContractDefinition, defineConfig, loadConfig } from "./config.js";
import { parseRawInput, InputFormat } from "./parsers.js";
import { fetchDocsContext, DocsResolver } from "./docs-fetcher.js";

export interface RezRuntimeAdapter {
  createDefaultCatalog: (repoDir: string, patchDir: string) => BasePatchCatalog;
  isLocalGitRepo: (repoDir: string) => Promise<boolean>;
  createGitReviewBranch: (options: CreateGitReviewBranchOptions) => Promise<GitReviewResult>;
  resolveRepoDir: (dir?: string) => string;
}

const DEFAULT_EDGE_ADAPTER: RezRuntimeAdapter = {
  createDefaultCatalog: () => new MemoryPatchCatalog(),
  isLocalGitRepo: async () => false,
  createGitReviewBranch: createRemoteGitReviewBranch,
  resolveRepoDir: (dir?: string) => dir || "/",
};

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
  quickjs?: QuickJSWASMModule;
  deduplicateDrift?: boolean;
  docsUrl?: string | string[];
  resolveDocs?: DocsResolver;
}

export type AutoDataOpsOptions = RezOptions;

export interface IngestOptions<T = any> {
  source: string;
  payload: Record<string, any> | any[] | string;
  format?: InputFormat;
  schema?: string | ContractDefinition;
  model?: ModelConfig | string;
  docsUrl?: string | string[];
  resolveDocs?: DocsResolver;
}

interface CachedPendingReview {
  branchName: string;
  prDetails: PullRequestDetails;
  patchVersion?: number;
  patchCode?: string;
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
  public quickjs?: QuickJSWASMModule;
  public deduplicateDrift: boolean;
  public docsUrl?: string | string[];
  public resolveDocs?: DocsResolver;

  private contracts = new Map<string, ContractDefinition>();
  private pendingReviews = new Map<string, CachedPendingReview>();
  private pendingHealings = new Map<string, Promise<IngestionResult<any>>>();
  private runtime: RezRuntimeAdapter;

  constructor(options: RezOptions = {}, runtime: RezRuntimeAdapter = DEFAULT_EDGE_ADAPTER) {
    this.runtime = runtime;
    this.repoDir = runtime.resolveRepoDir(options.repoDir || options.config?.git?.repoDir);
    this.patchDir = options.patchDir || options.config?.git?.patchDir || "patches";
    this.baseBranch = options.baseBranch || options.config?.git?.baseBranch || "main";
    this.modelConfig = options.model ?? options.config?.model;
    this.defaultSchemaName = options.schema || "DefaultContract";
    this.quickjs = options.quickjs;
    this.deduplicateDrift = options.deduplicateDrift ?? true;
    this.docsUrl = options.docsUrl;
    this.resolveDocs = options.resolveDocs;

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

    if (options.catalog) {
      this.catalog = options.catalog;
    } else if (options.patches) {
      this.catalog = new MemoryPatchCatalog(options.patches);
    } else {
      this.catalog = runtime.createDefaultCatalog(this.repoDir, this.patchDir);
    }
  }

  public get schemaName(): string {
    return this.defaultSchemaName;
  }

  public get fieldSpecs(): Record<string, string> {
    const contract = this.contracts.get(this.defaultSchemaName);
    return contract ? extractFieldSpecs(contract) : {};
  }

  public registerContract(name: string, contract: ContractDefinition): this {
    this.contracts.set(name, contract);
    return this;
  }

  public getContract(name: string): ContractDefinition | undefined {
    return this.contracts.get(name);
  }

  public registerPatch(sourceId: string, patchCode: string): this {
    this.catalog.savePatch(sourceId, patchCode);
    this.clearPendingReview(sourceId);
    return this;
  }

  /**
   * Lists all stored patch versions for a source in ascending order.
   */
  public listPatchVersions(sourceId: string): number[] {
    return this.catalog.listPatchVersions ? this.catalog.listPatchVersions(sourceId) : [];
  }

  /**
   * Rolls back the active patch for a source to `targetVersion` (or previous version if omitted).
   * Returns the newly active version number, or null if rollback is unavailable.
   */
  public rollbackPatch(sourceId: string, targetVersion?: number): number | null {
    if (!this.catalog.rollbackPatch) {
      return null;
    }
    return this.catalog.rollbackPatch(sourceId, targetVersion);
  }

  /**
   * Clears cached pending review state for a source (or all sources).
   */
  public clearPendingReview(sourceId?: string): void {
    if (!sourceId) {
      this.pendingReviews.clear();
      return;
    }
    for (const key of this.pendingReviews.keys()) {
      if (key.startsWith(`${sourceId}::`)) {
        this.pendingReviews.delete(key);
      }
    }
  }

  public async hasGitLedger(): Promise<boolean> {
    if (this.gitToken && this.gitRepository && this.gitRepository.includes("/")) {
      return true;
    }
    return await this.runtime.isLocalGitRepo(this.repoDir);
  }

  public async ensureGitRepository(): Promise<void> {
    const hasAccess = await this.hasGitLedger();
    if (!hasAccess) {
      throw new Error(
        `[rez] Git repository is mandatory (or configure remote GitOps connection via GITHUB_TOKEN & GITHUB_REPOSITORY). Rez uses Git as its versioned patch ledger and review system. Please either initialize a local git repository ('git init') or configure remote GitOps credentials.`
      );
    }
  }

  public async ingest<T = any>(options: IngestOptions<T>): Promise<IngestionResult<T>> {
    const { source, payload, format = "auto", schema, model, docsUrl, resolveDocs } = options;

    await this.ensureGitRepository();

    const { parsed: parsedPayload, detectedFormat } = parseRawInput(payload, format);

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

    // Fast-Path: Check active patch catalog
    const activePatch = this.catalog.getPatch(source);
    const patchVer = this.catalog.getPatchVersion(source);

    if (activePatch) {
      const patchExec = await executePatch<T>(activePatch, parsedPayload, contractToUse, 2000, this.quickjs);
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

    // Baseline: Validate payload directly against contract
    const validation = validatePayload<T>(parsedPayload, contractToUse);
    if (validation.isValid && validation.data !== undefined) {
      return new IngestionResult<T>({
        status: "SUCCESS",
        driftDetected: false,
        data: validation.data,
        sourceId: source,
        schemaName,
      });
    }

    const dedupKey = `${source}::${schemaName}`;

    // Guard 1: Cached pending review for this source/schema
    if (this.deduplicateDrift) {
      const cached = this.pendingReviews.get(dedupKey);
      if (cached) {
        return new IngestionResult<T>({
          status: "PENDING_GIT_REVIEW",
          driftDetected: true,
          data: null,
          sourceId: source,
          schemaName,
          patchCode: cached.patchCode,
          patchVersion: cached.patchVersion,
          reviewBranch: cached.branchName,
          prDetails: cached.prDetails,
          error: `Schema drift already intercepted. Awaiting review on branch '${cached.branchName}'.`,
        });
      }

      // Guard 2: Coalesce concurrent in-flight healing requests for the same source/schema
      const inflight = this.pendingHealings.get(dedupKey);
      if (inflight) {
        return (await inflight) as IngestionResult<T>;
      }
    }

    const healingPromise = this.healAndCreateReview<T>({
      source,
      schemaName,
      payload: parsedPayload,
      inputFormat: detectedFormat,
      contractToUse,
      fieldSpecs,
      validationError: validation.error,
      modelOverride: model || this.modelConfig,
      docsUrl: docsUrl ?? this.docsUrl,
      resolveDocs: resolveDocs ?? this.resolveDocs,
      dedupKey,
    });

    if (this.deduplicateDrift) {
      this.pendingHealings.set(dedupKey, healingPromise);
    }

    try {
      return await healingPromise;
    } finally {
      this.pendingHealings.delete(dedupKey);
    }
  }

  private async healAndCreateReview<T>(params: {
    source: string;
    schemaName: string;
    payload: any;
    inputFormat: string;
    contractToUse: ContractDefinition;
    fieldSpecs: Record<string, string>;
    validationError?: string;
    modelOverride?: ModelConfig | string;
    docsUrl?: string | string[];
    resolveDocs?: DocsResolver;
    dedupKey: string;
  }): Promise<IngestionResult<T>> {
    const {
      source,
      schemaName,
      payload,
      inputFormat,
      contractToUse,
      fieldSpecs,
      validationError,
      modelOverride,
      docsUrl,
      resolveDocs,
      dedupKey,
    } = params;

    // Guard 3: Check GitHub for an already-open review PR before invoking AI
    if (this.deduplicateDrift && this.gitToken && this.gitRepository && this.gitRepository.includes("/")) {
      const existingPr = await findOpenReviewPr({
        token: this.gitToken,
        repoSlug: this.gitRepository,
        sourceId: source,
      });
      if (existingPr) {
        const prDetails: PullRequestDetails = {
          branchName: existingPr.branchName,
          remotePrUrl: existingPr.prUrl,
        };
        this.pendingReviews.set(dedupKey, {
          branchName: existingPr.branchName,
          prDetails,
        });
        return new IngestionResult<T>({
          status: "PENDING_GIT_REVIEW",
          driftDetected: true,
          data: null,
          sourceId: source,
          schemaName,
          reviewBranch: existingPr.branchName,
          prDetails,
          error: `Schema drift intercepted. Open PR already exists on '${existingPr.branchName}': ${existingPr.prUrl}`,
        });
      }
    }

    // Fetch optional vendor documentation / changelog context before AI synthesis
    const docsContext =
      docsUrl || resolveDocs
        ? await fetchDocsContext({
            docsUrl,
            resolveDocs,
            context: {
              source,
              schemaName,
              inputFormat,
              validationError,
            },
          })
        : undefined;

    // Synthesize patch using AI engine
    const healing = await runSelfHealingAgent({
      brokenPayload: payload,
      fieldSpecs,
      schemaName,
      validationError,
      inputFormat,
      docsContext,
      modelOverride: modelOverride as any,
      quickjs: this.quickjs,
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

    // Verify synthesized patch in WebAssembly QuickJS isolate sandbox
    const testExec = await executePatch<T>(healing.patchCode, payload, contractToUse, 2000, this.quickjs);
    if (!testExec.success || testExec.data === undefined) {
      return new IngestionResult<T>({
        status: "HEALING_FAILED",
        driftDetected: true,
        sourceId: source,
        schemaName,
        error: `Generated patch failed sandbox verification: ${testExec.error}`,
      });
    }

    // Universal GitOps Review
    const nextVer = (this.catalog.getPatchVersion(source) || 0) + 1;
    const gitInfo = await this.runtime.createGitReviewBranch({
      sourceId: source,
      schemaName,
      patchCode: healing.patchCode,
      version: nextVer,
      repoDir: this.repoDir,
      pushRemote: this.autoPush,
      baseBranch: this.baseBranch,
      gitToken: this.gitToken,
      gitRepository: this.gitRepository,
      validationError,
      customCommitMsg: healing.patchResult?.commitMessage,
      customPrBody: healing.patchResult?.prSummary,
    });

    if (this.deduplicateDrift) {
      this.pendingReviews.set(dedupKey, {
        branchName: gitInfo.branchName,
        prDetails: gitInfo,
        patchVersion: nextVer,
        patchCode: healing.patchCode,
      });
    }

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
