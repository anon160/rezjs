import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { simpleGit } from "simple-git";
import {
  exportPatchFile,
  generateSemanticCommitMessage,
  generatePrMarkdown,
  createGitReviewBranch,
  createGitHubReviewPr,
  findOpenReviewPr,
  isGitRepository,
  listReviewBranches,
  toBase64,
  generatePatchContent,
} from "../src/git-review.js";

describe("GitOps Review Engine (Local & Universal Cloud REST)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-test-"));
  });

  afterEach(() => {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("should accurately detect non-git directory", async () => {
    const isRepo = await isGitRepository(tmpDir);
    expect(isRepo).toBe(false);
  });

  it("should encode content to standard base64 universally", () => {
    const raw = "export function transform(raw) { return raw; }";
    const encoded = toBase64(raw);
    const decoded = Buffer.from(encoded, "base64").toString("utf-8");
    expect(decoded).toBe(raw);
  });

  it("should generate standardized patch content with metadata header", () => {
    const content = generatePatchContent(
      "function transform(raw) { return raw; }",
      "vendor_feed",
      "CustomerOrder",
      2
    );
    expect(content).toContain("Rez (rezjs) Self-Healing Schema Patch");
    expect(content).toContain("Source Feed:   vendor_feed");
    expect(content).toContain("Target Schema: CustomerOrder");
    expect(content).toContain("Patch Version: v2");
    expect(content).toContain("PASSED (WebAssembly QuickJS isolate sandbox)");
    expect(content).toContain("function transform(raw)");
  });

  it("should export patch files with standardized metadata header to disk", () => {
    const patch = "function transform(raw) { return raw; }";
    const filePath = exportPatchFile(patch, "vendor_maersk", "LogisticsShipment", 1, tmpDir);

    expect(fs.existsSync(filePath)).toBe(true);
    const content = fs.readFileSync(filePath, "utf-8");
    expect(content).toContain("Rez (rezjs) Self-Healing Schema Patch");
    expect(content).toContain("Source Feed:   vendor_maersk");
    expect(content).toContain("Patch Version: v1");
    expect(content).toContain("function transform(raw)");
  });

  it("should generate descriptive Conventional Commit messages", () => {
    const msg = generateSemanticCommitMessage("vendor_feed", "LogisticsShipment");
    expect(msg).toBe("fix(pipeline): adapt vendor_feed to LogisticsShipment schema drift");

    const custom = generateSemanticCommitMessage("feed", "Schema", "feat(feed): manual override");
    expect(custom).toBe("feat(feed): manual override");
  });

  it("should generate comprehensive PR markdown bodies", () => {
    const md = generatePrMarkdown(
      "vendor_feed",
      "Shipment",
      "function transform(raw) { return raw; }",
      "Missing container_id"
    );
    expect(md).toContain("Rez Autonomous Patch Review");
    expect(md).toContain("vendor_feed");
    expect(md).toContain("Missing container_id");
  });

  it("should provision review branch and author commit using simple-git in local repository", async () => {
    // Initialize a temporary Git repo using simpleGit
    const git = simpleGit(tmpDir);
    await git.init();
    await git.addConfig("user.name", "Test Runner");
    await git.addConfig("user.email", "test@example.com");

    const isRepo = await isGitRepository(tmpDir);
    expect(isRepo).toBe(true);

    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Test Repo\n");
    await git.add("README.md");
    await git.commit("Initial commit");

    const result = await createGitReviewBranch({
      sourceId: "hapag_feed",
      schemaName: "LogisticsShipment",
      patchCode: "function transform(raw) { return raw; }",
      version: 1,
      repoDir: tmpDir,
    });

    expect(result.branchName).toBe("rez-patch/patch-hapag_feed-v1");
    expect(result.commitMessage).toContain("hapag_feed");

    // Verify branch was created and is listed
    const reviewBranches = await listReviewBranches(tmpDir);
    expect(reviewBranches).toContain("rez-patch/patch-hapag_feed-v1");

    // Verify commit tree has the patch file
    const log = await git.log({ from: "HEAD", to: result.branchName });
    expect(log.latest?.message).toContain("hapag_feed");
  });

  it("should execute remote GitOps via GitHub REST API without local git binary", async () => {
    const mockRefGet = vi.fn().mockResolvedValue({
      data: { object: { sha: "base-sha-12345" } },
    });
    const mockRefCreate = vi.fn().mockResolvedValue({
      data: { ref: "refs/heads/rez-patch/patch-maersk-v1" },
    });
    const mockGetContent = vi.fn().mockRejectedValue({ status: 404 });
    const mockCreateFile = vi.fn().mockResolvedValue({
      data: { commit: { sha: "commit-sha-67890" } },
    });
    const mockCreatePull = vi.fn().mockResolvedValue({
      data: { html_url: "https://github.com/acme/repo/pull/42" },
    });

    const mockOctokit = {
      rest: {
        git: {
          getRef: mockRefGet,
          createRef: mockRefCreate,
        },
        repos: {
          get: vi.fn(),
          getContent: mockGetContent,
          createOrUpdateFileContents: mockCreateFile,
        },
        pulls: {
          create: mockCreatePull,
          list: vi.fn(),
        },
      },
    } as any;

    const res = await createGitHubReviewPr({
      token: "ghp_test_token_123",
      repoSlug: "acme/repo",
      branchName: "rez-patch/patch-maersk-v1",
      baseBranch: "main",
      patchFilename: "LogisticsShipment_maersk_v1.ts",
      patchContent: "function transform(raw) { return raw; }",
      commitMessage: "fix(maersk): adapt schema drift",
      prTitle: "fix(maersk): schema patch",
      prBody: "PR summary details",
      octokit: mockOctokit,
    });

    expect(res.prUrl).toBe("https://github.com/acme/repo/pull/42");
    expect(res.commitSha).toBe("commit-sha-67890");
    expect(mockRefGet).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "acme", repo: "repo", ref: "heads/main" })
    );
    expect(mockRefCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "repo",
        ref: "refs/heads/rez-patch/patch-maersk-v1",
        sha: "base-sha-12345",
      })
    );
    expect(mockCreateFile).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "repo",
        path: "patches/LogisticsShipment_maersk_v1.ts",
        branch: "rez-patch/patch-maersk-v1",
      })
    );
    expect(mockCreatePull).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "repo",
        title: "fix(maersk): schema patch",
        head: "rez-patch/patch-maersk-v1",
        base: "main",
      })
    );
  });

  it("should integrate remote GitHub GitOps when credentials are provided in createGitReviewBranch", async () => {
    const mockRefGet = vi.fn().mockResolvedValue({
      data: { object: { sha: "base-sha-999" } },
    });
    const mockRefCreate = vi.fn().mockResolvedValue({
      data: { ref: "refs/heads/rez-patch/patch-stripe_feed-v1" },
    });
    const mockGetContent = vi.fn().mockRejectedValue({ status: 404 });
    const mockCreateFile = vi.fn().mockResolvedValue({
      data: { commit: { sha: "commit-sha-stripe" } },
    });
    const mockCreatePull = vi.fn().mockResolvedValue({
      data: { html_url: "https://github.com/corp/payments/pull/101" },
    });

    const mockOctokit = {
      rest: {
        git: { getRef: mockRefGet, createRef: mockRefCreate },
        repos: { get: vi.fn(), getContent: mockGetContent, createOrUpdateFileContents: mockCreateFile },
        pulls: { create: mockCreatePull, list: vi.fn() },
      },
    } as any;

    const result = await createGitReviewBranch({
      sourceId: "stripe_feed",
      schemaName: "Invoice",
      patchCode: "function transform(raw) { return raw; }",
      version: 1,
      repoDir: tmpDir,
      gitToken: "ghp_mock_token",
      gitRepository: "corp/payments",
      pushRemote: true,
      octokit: mockOctokit,
    });

    expect(result.remotePrUrl).toBe("https://github.com/corp/payments/pull/101");
    expect(result.branchName).toBe("rez-patch/patch-stripe_feed-v1");
  });

  it("should detect an already-open review PR via findOpenReviewPr", async () => {
    const mockOctokit = {
      rest: {
        pulls: {
          list: vi.fn().mockResolvedValue({
            data: [
              {
                number: 77,
                html_url: "https://github.com/acme/mcp-crawler/pull/77",
                head: { ref: "rez-patch/patch-shopify_mcp-v1" },
              },
            ],
          }),
        },
      },
    } as any;

    const existing = await findOpenReviewPr({
      token: "ghp_mock",
      repoSlug: "acme/mcp-crawler",
      sourceId: "shopify_mcp",
      octokit: mockOctokit,
    });

    expect(existing).toEqual({
      branchName: "rez-patch/patch-shopify_mcp-v1",
      prUrl: "https://github.com/acme/mcp-crawler/pull/77",
      prNumber: 77,
    });
  });
});
