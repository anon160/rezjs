import { Octokit } from "@octokit/rest";

export interface GitReviewResult {
  branchName: string;
  commitMessage: string;
  prTitle: string;
  prBody: string;
  patchFile: string;
  remotePrUrl?: string | null;
}

export function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_").toLowerCase().replace(/^_+|_+$/g, "");
}

export function toBase64(str: string): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(str, "utf-8").toString("base64");
  }
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Formats standardized patch content with metadata header.
 */
export function generatePatchContent(
  patchCode: string,
  sourceId: string,
  schemaName: string = "DynamicSchema",
  version: number = 1
): string {
  const timestamp = new Date().toISOString();
  const header = `/**
 * Rez (rezjs) Self-Healing Schema Patch
 * Source Feed:   ${sourceId}
 * Target Schema: ${schemaName}
 * Patch Version: v${version}
 * Generated At:  ${timestamp}
 * Verification:  PASSED (WebAssembly QuickJS isolate sandbox)
 * Review Status: PENDING ENTERPRISE GIT REVIEW
 */

`;
  return header + patchCode.trim() + "\n";
}

export function generateSemanticCommitMessage(
  sourceId: string,
  schemaName: string,
  customMsg?: string
): string {
  if (customMsg && customMsg.trim()) return customMsg.trim();
  const cleanSource = sanitizeName(sourceId);
  return `fix(pipeline): adapt ${cleanSource} to ${schemaName} schema drift`;
}

export function generatePrMarkdown(
  sourceId: string,
  schemaName: string,
  patchCode: string,
  validationError?: string,
  customBody?: string
): string {
  if (customBody && customBody.trim()) return customBody.trim();

  return `## 🤖 Rez Autonomous Patch Review

### Incident Overview
- **Source Identifier:** \`${sourceId}\`
- **Target Contract Schema:** \`${schemaName}\`
- **Status:** Verified in WebAssembly QuickJS isolate sandbox.

### Detected Schema Drift
\`\`\`text
${validationError || "Schema contract validation failure intercepted on live payload."}
\`\`\`

### Proposed Transformation Patch
\`\`\`javascript
${patchCode}
\`\`\`

### Review Instructions
1. Review the proposed transformation mapping above.
2. Verify that unit conversions and field mappings align with business expectations.
3. Merge this Pull Request to approve and deploy the patch to production.
`;
}

export interface GitHubGitOpsOptions {
  token: string;
  repoSlug: string; // "owner/repo"
  branchName: string;
  baseBranch?: string; // default "main"
  patchFilename: string;
  patchContent: string;
  commitMessage: string;
  prTitle: string;
  prBody: string;
  octokit?: Octokit;
}

export interface GitHubGitOpsResult {
  prUrl: string;
  branchName: string;
  commitSha: string;
}

export interface OpenReviewPrMatch {
  branchName: string;
  prUrl: string;
  prNumber: number;
}

/**
 * Checks GitHub for an already-open Rez review PR for the given sourceId.
 * Prevents duplicate LLM synthesis and duplicate PRs under high concurrency (e.g. crawlers).
 */
export async function findOpenReviewPr(options: {
  token: string;
  repoSlug: string;
  sourceId: string;
  octokit?: Octokit;
}): Promise<OpenReviewPrMatch | null> {
  const { token, repoSlug, sourceId, octokit: customOctokit } = options;
  if (!token || !repoSlug || !repoSlug.includes("/")) return null;

  const [owner, repo] = repoSlug.split("/");
  const octokit = customOctokit || new Octokit({ auth: token });
  const cleanSource = sanitizeName(sourceId);
  const branchPrefix = `rez-patch/patch-${cleanSource}-`;

  try {
    const openPrs = await octokit.rest.pulls.list({
      owner,
      repo,
      state: "open",
      per_page: 50,
    });

    const match = openPrs.data.find((pr) => pr.head?.ref?.startsWith(branchPrefix));
    if (match) {
      return {
        branchName: match.head.ref,
        prUrl: match.html_url,
        prNumber: match.number,
      };
    }
  } catch {
    // Non-fatal: fall through to normal healing if GitHub list fails
  }
  return null;
}

/**
 * Universal GitHub REST GitOps implementation.
 * Creates branches, commits patch files, and opens PRs entirely via HTTPS fetch.
 * Zero node:child_process, zero local disk writes, runs identically in Edge/Workers/Node.
 */
export async function createGitHubReviewPr(options: GitHubGitOpsOptions): Promise<GitHubGitOpsResult> {
  const {
    token,
    repoSlug,
    branchName,
    baseBranch = "main",
    patchFilename,
    patchContent,
    commitMessage,
    prTitle,
    prBody,
    octokit: customOctokit,
  } = options;

  if (!repoSlug || !repoSlug.includes("/")) {
    throw new Error(`[GitReview] Invalid GitHub repository slug "${repoSlug}". Expected "owner/repo" format.`);
  }

  const [owner, repo] = repoSlug.split("/");
  const octokit = customOctokit || new Octokit({ auth: token });

  // 1. Get base branch commit SHA
  let baseSha: string;
  try {
    const baseRef = await octokit.rest.git.getRef({
      owner,
      repo,
      ref: `heads/${baseBranch}`,
    });
    baseSha = baseRef.data.object.sha;
  } catch {
    const repoInfo = await octokit.rest.repos.get({ owner, repo });
    const defaultBranch = repoInfo.data.default_branch || "main";
    const baseRef = await octokit.rest.git.getRef({
      owner,
      repo,
      ref: `heads/${defaultBranch}`,
    });
    baseSha = baseRef.data.object.sha;
  }

  // 2. Create review branch if it does not already exist
  try {
    await octokit.rest.git.createRef({
      owner,
      repo,
      ref: `refs/heads/${branchName}`,
      sha: baseSha,
    });
  } catch (err: any) {
    if (err?.status !== 422 && !String(err?.message || "").includes("already exists")) {
      throw err;
    }
  }

  // 3. Check if file already exists on branch
  const filePath = `patches/${patchFilename}`;
  let fileSha: string | undefined;
  try {
    const existing = await octokit.rest.repos.getContent({
      owner,
      repo,
      path: filePath,
      ref: branchName,
    });
    if (existing.data && !Array.isArray(existing.data) && "sha" in existing.data) {
      fileSha = existing.data.sha;
    }
  } catch {
    // File does not exist yet
  }

  // 4. Create or update patch file on the branch
  const contentBase64 = toBase64(patchContent);
  const commitRes = await octokit.rest.repos.createOrUpdateFileContents({
    owner,
    repo,
    path: filePath,
    message: commitMessage,
    content: contentBase64,
    branch: branchName,
    sha: fileSha,
  });

  // 5. Open Pull Request or find existing open PR
  let prUrl: string = "";
  try {
    const pr = await octokit.rest.pulls.create({
      owner,
      repo,
      title: prTitle,
      head: branchName,
      base: baseBranch,
      body: prBody,
    });
    prUrl = pr.data.html_url;
  } catch (err: any) {
    if (err?.status === 422 || String(err?.message || "").includes("already exists")) {
      const existingPrs = await octokit.rest.pulls.list({
        owner,
        repo,
        head: `${owner}:${branchName}`,
        state: "open",
      });
      if (existingPrs.data.length > 0) {
        prUrl = existingPrs.data[0].html_url;
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }

  return {
    prUrl,
    branchName,
    commitSha: commitRes.data.commit?.sha || "",
  };
}

export interface CreateGitReviewBranchOptions {
  sourceId: string;
  schemaName?: string;
  patchCode: string;
  version?: number;
  repoDir?: string;
  pushRemote?: boolean;
  baseBranch?: string;
  validationError?: string;
  customCommitMsg?: string;
  customPrTitle?: string;
  customPrBody?: string;
  gitToken?: string;
  gitRepository?: string;
  octokit?: Octokit;
}

/**
 * Pure Web-Standards remote GitOps branch & PR creator (zero node:* dependencies).
 */
export async function createRemoteGitReviewBranch(options: CreateGitReviewBranchOptions): Promise<GitReviewResult> {
  const {
    sourceId,
    schemaName = "DynamicSchema",
    patchCode,
    version = 1,
    pushRemote,
    baseBranch = "main",
    validationError,
    customCommitMsg,
    customPrTitle,
    customPrBody,
    gitToken,
    gitRepository,
    octokit,
  } = options;

  const cleanSource = sanitizeName(sourceId);
  const cleanSchema = sanitizeName(schemaName);
  const filename = `${cleanSchema}_${cleanSource}_v${version}.js`;
  const branchName = `rez-patch/patch-${cleanSource}-v${version}`;
  const patchContent = generatePatchContent(patchCode, sourceId, schemaName, version);

  const commitMessage = generateSemanticCommitMessage(sourceId, schemaName, customCommitMsg);
  const prTitle = customPrTitle || `fix(${cleanSource}): adapt schema to ${schemaName} contract`;
  const prBody = generatePrMarkdown(sourceId, schemaName, patchCode, validationError, customPrBody);
  const patchFilePath = `patches/${filename}`;

  let remotePrUrl: string | null = null;
  const token = gitToken || (typeof process !== "undefined" ? process.env?.GITHUB_TOKEN : undefined);
  const repoSlug = gitRepository || (typeof process !== "undefined" ? process.env?.GITHUB_REPOSITORY : undefined);
  const hasRemoteCredentials = Boolean(token && repoSlug && repoSlug.includes("/"));
  const shouldPushRemote = pushRemote ?? hasRemoteCredentials;

  if (hasRemoteCredentials && shouldPushRemote) {
    try {
      const gitOpsRes = await createGitHubReviewPr({
        token: token!,
        repoSlug: repoSlug!,
        branchName,
        baseBranch,
        patchFilename: filename,
        patchContent,
        commitMessage,
        prTitle,
        prBody,
        octokit,
      });
      remotePrUrl = gitOpsRes.prUrl;
    } catch (err: any) {
      console.warn(`[GitReview] Warning: Remote GitHub PR creation failed: ${err?.message || err}`);
    }
  }

  return {
    branchName,
    commitMessage,
    prTitle,
    prBody,
    patchFile: patchFilePath,
    remotePrUrl,
  };
}
