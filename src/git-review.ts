import * as fs from "node:fs";
import * as path from "node:path";
import {
  GitReviewResult,
  CreateGitReviewBranchOptions,
  sanitizeName,
  generatePatchContent,
  generateSemanticCommitMessage,
  generatePrMarkdown,
  createRemoteGitReviewBranch,
} from "./git-ops.js";

export * from "./git-ops.js";

export function isFilesystemAvailable(): boolean {
  try {
    return (
      typeof fs !== "undefined" &&
      typeof fs.existsSync === "function" &&
      typeof fs.writeFileSync === "function"
    );
  } catch {
    return false;
  }
}

let simpleGitModule: any = null;

export async function getSimpleGit(cwd: string) {
  try {
    if (!simpleGitModule) {
      const imported = await import("simple-git");
      simpleGitModule = imported.simpleGit || imported.default || imported;
    }
    return simpleGitModule(cwd);
  } catch {
    return null;
  }
}

/**
 * Exports verified patch code to patches/ directory if filesystem is accessible.
 */
export function exportPatchFile(
  patchCode: string,
  sourceId: string,
  schemaName: string = "DynamicSchema",
  version: number = 1,
  baseDir?: string
): string {
  const root = baseDir ? path.resolve(baseDir) : process.cwd();
  const patchesDir = path.join(root, "patches");
  if (isFilesystemAvailable()) {
    try {
      fs.mkdirSync(patchesDir, { recursive: true });
    } catch {
      // Ignored in read-only / edge environments
    }
  }

  const cleanSource = sanitizeName(sourceId);
  const cleanSchema = sanitizeName(schemaName);
  const filename = `${cleanSchema}_${cleanSource}_v${version}.js`;
  const filepath = path.join(patchesDir, filename);

  const fullContent = generatePatchContent(patchCode, sourceId, schemaName, version);
  if (isFilesystemAvailable()) {
    try {
      fs.writeFileSync(filepath, fullContent, "utf-8");
    } catch {
      // Ignored in read-only / edge environments
    }
  }
  return filepath;
}

export async function isGitRepository(repoDir?: string): Promise<boolean> {
  const cwd = repoDir ? path.resolve(repoDir) : process.cwd();
  try {
    if (isFilesystemAvailable() && fs.existsSync(path.join(cwd, ".git"))) {
      return true;
    }
    const git = await getSimpleGit(cwd);
    if (!git) return false;
    return await git.checkIsRepo();
  } catch {
    return false;
  }
}

export async function listReviewBranches(repoDir?: string): Promise<string[]> {
  const cwd = repoDir ? path.resolve(repoDir) : process.cwd();
  if (!(await isGitRepository(cwd))) return [];
  try {
    const git = await getSimpleGit(cwd);
    if (!git) return [];
    const branchSummary = await git.branchLocal();
    return branchSummary.all.filter(
      (b: string) => b.startsWith("rez-patch/") || b.startsWith("autodataops-patch/")
    );
  } catch {
    return [];
  }
}

/**
 * Universal GitOps Review Branch creator.
 * Orchestrates remote GitHub REST GitOps and local Git repository commits seamlessly.
 */
export async function createGitReviewBranch(options: CreateGitReviewBranchOptions): Promise<GitReviewResult> {
  const {
    sourceId,
    schemaName = "DynamicSchema",
    patchCode,
    version = 1,
    repoDir,
  } = options;

  const cwd = repoDir ? path.resolve(repoDir) : process.cwd();
  const result = await createRemoteGitReviewBranch(options);

  // 1. Export patch file to local filesystem if available
  let patchFilePath = result.patchFile;
  if (isFilesystemAvailable()) {
    try {
      patchFilePath = exportPatchFile(patchCode, sourceId, schemaName, version, cwd);
    } catch {
      // Ignored on edge / read-only environments
    }
  }

  // 2. Local Git execution (if inside local Git repository and local git CLI available)
  if (await isGitRepository(cwd)) {
    try {
      const git = await getSimpleGit(cwd);
      if (git) {
        const branchSummary = await git.branchLocal();
        const originalBranch = branchSummary.current;

        if (branchSummary.all.includes(result.branchName)) {
          await git.checkout(result.branchName);
        } else {
          await git.checkoutLocalBranch(result.branchName);
        }

        const relPatchPath = path.isAbsolute(patchFilePath) ? path.relative(cwd, patchFilePath) : patchFilePath;
        await git.add(relPatchPath);
        await git.commit(result.commitMessage);

        if (originalBranch && originalBranch !== result.branchName) {
          await git.checkout(originalBranch);
        }
      }
    } catch (err: any) {
      console.warn(`[GitReview] Warning while running local git operations: ${err?.message || err}`);
    }
  }

  return {
    ...result,
    patchFile: patchFilePath,
  };
}
