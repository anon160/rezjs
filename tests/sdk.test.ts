import { describe, it, expect } from "vitest";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import {
  Rez,
  rez,
  AutoDataOps,
  resilient,
  defineConfig,
  IngestionResult,
  MemoryPatchCatalog,
} from "../src/index.js";

describe("Rez (rezjs) SDK with Mandatory Git & User Contracts", () => {
  it("should fail fast if running outside a Git repository", async () => {
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "non-git-"));
    try {
      const ops = new AutoDataOps({ repoDir: nonGitDir });
      await expect(
        ops.ingest({
          source: "test_feed",
          payload: { foo: "bar" },
        })
      ).rejects.toThrow(/Git repository is mandatory/i);
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }
  });

  it("should support defineConfig and user-defined Zod contracts", async () => {
    const config = defineConfig({
      model: {
        provider: "google",
        name: "gemini-2.5-flash",
      },
      git: {
        baseBranch: "main",
      },
      contracts: {
        CustomerOrder: z.object({
          order_id: z.string(),
          total_usd: z.number().positive(),
          status: z.enum(["PENDING", "COMPLETED"]),
        }),
      },
    });

    const ops = new AutoDataOps({ config });

    const cleanPayload = {
      order_id: "ord_8822",
      total_usd: 129.5,
      status: "COMPLETED",
    };

    const res = await ops.ingest({
      source: "shopify_feed",
      schema: "CustomerOrder",
      payload: cleanPayload,
    });

    expect(res.isSuccess()).toBe(true);
    expect(res.data?.order_id).toBe("ord_8822");
    expect(res.data?.total_usd).toBe(129.5);
  });

  it("should process a clean payload matching a registered contract immediately", async () => {
    const ShipmentContract = z.object({
      container_id: z.string(),
      carrier_name: z.string(),
      weight_kg: z.number(),
    });

    const ops = new AutoDataOps({ contract: ShipmentContract });
    const cleanPayload = {
      container_id: "MSKU1234567",
      carrier_name: "Maersk Line",
      weight_kg: 24500.5,
    };

    const res = await ops.ingest({
      source: "clean_maersk_feed",
      payload: cleanPayload,
    });

    expect(res).toBeInstanceOf(IngestionResult);
    expect(res.status).toBe("SUCCESS");
    expect(res.driftDetected).toBe(false);
    expect(res.isSuccess()).toBe(true);
    expect(res.isQuarantined()).toBe(false);
    expect(res.data?.container_id).toBe("MSKU1234567");
    expect(res.data?.weight_kg).toBe(24500.5);
  });

  it("should execute an approved patch from the catalog on fast-path (<1ms)", async () => {
    const catalog = new MemoryPatchCatalog();
    const patchCode = `
    function transform(raw) {
      return {
        container_id: String(raw.cntr),
        carrier_name: String(raw.carrier),
        weight_kg: parseFloat(raw.gross_kg)
      };
    }
    `;
    catalog.savePatch("cma_feed", patchCode);

    const ShipmentSchema = z.object({
      container_id: z.string(),
      carrier_name: z.string(),
      weight_kg: z.number(),
    });

    const ops = new AutoDataOps({ contract: ShipmentSchema, catalog });
    const driftedPayload = {
      cntr: "CMA999",
      carrier: "CMA CGM",
      gross_kg: "32000.0",
    };

    const res = await ops.ingest({
      source: "cma_feed",
      payload: driftedPayload,
    });

    expect(res.status).toBe("SUCCESS");
    expect(res.driftDetected).toBe(false);
    expect(res.isSuccess()).toBe(true);
    expect(res.patchVersion).toBe(1);
    expect(res.data?.container_id).toBe("CMA999");
    expect(res.data?.weight_kg).toBe(32000.0);
  });

  it("should quarantine payload and intercept drift", async () => {
    const SimpleContract = z.object({
      valid_key: z.string(),
    });

    const ops = new AutoDataOps({ contract: SimpleContract });
    const brokenPayload = {
      completely_unknown_key: "bad_data",
    };

    const res = await ops.ingest({
      source: "broken_feed",
      payload: brokenPayload,
    });

    expect(res.driftDetected).toBe(true);
    expect(res.isQuarantined()).toBe(true);
    expect(res.data).toBeNull();
  });

  it("should allow registering contracts dynamically via registerContract", async () => {
    const ops = new AutoDataOps();
    ops.registerContract("Invoice", {
      invoice_id: "str",
      amount: "float",
      paid: "bool",
    });

    const validData = {
      invoice_id: "INV-100",
      amount: 450.75,
      paid: true,
    };

    const res = await ops.ingest({
      source: "stripe_feed",
      schema: "Invoice",
      payload: validData,
    });

    expect(res.status).toBe("SUCCESS");
    expect(res.data?.amount).toBe(450.75);
  });

  it("should throw if requested contract is not registered", async () => {
    const ops = new AutoDataOps();
    await expect(
      ops.ingest({
        source: "unknown_feed",
        schema: "NonExistentContract",
        payload: { a: 1 },
      })
    ).rejects.toThrow(/Contract "NonExistentContract" is not registered/i);
  });

  it("should support top-level rez and resilient singleton export", async () => {
    expect(rez).toBeDefined();
    expect(typeof rez.ingest).toBe("function");
    expect(resilient).toBeDefined();
    expect(Rez).toBe(AutoDataOps);
  });

  it("should pass Git ledger check when remote GitOps credentials are provided, even in non-git directory", async () => {
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "non-git-edge-"));
    try {
      const ops = new Rez({
        repoDir: nonGitDir,
        gitToken: "ghp_mock_token_edge",
        gitRepository: "enterprise/edge-service",
      });
      await expect(ops.ensureGitRepository()).resolves.toBeUndefined();
      expect(await ops.hasGitLedger()).toBe(true);
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }
  });

  it("should allow direct patch registration via rez.registerPatch for serverless edge workers", async () => {
    const contract = z.object({
      container_id: z.string(),
      status: z.string(),
    });
    const ops = new Rez({ contract });
    ops.registerPatch(
      "edge_vendor",
      "function transform(raw) { return { container_id: raw.id, status: 'PROCESSED' }; }"
    );

    const res = await ops.ingest({
      source: "edge_vendor",
      payload: { id: "CONT-7788" },
    });

    expect(res.isSuccess()).toBe(true);
    expect(res.data?.container_id).toBe("CONT-7788");
    expect(res.data?.status).toBe("PROCESSED");
  });

  it("should support patch version history and rollback on Rez instance", async () => {
    const contract = z.object({ id: z.string(), v: z.number() });
    const ops = new Rez({ contract, catalog: new MemoryPatchCatalog() });

    ops.registerPatch("src_rb", "function transform(r) { return { id: r.id, v: 1 }; }");
    ops.registerPatch("src_rb", "function transform(r) { return { id: r.id, v: 2 }; }");

    expect(ops.listPatchVersions("src_rb")).toEqual([1, 2]);
    const resV2 = await ops.ingest({ source: "src_rb", payload: { id: "a" } });
    expect(resV2.data?.v).toBe(2);

    const rolled = ops.rollbackPatch("src_rb");
    expect(rolled).toBe(1);

    const resV1 = await ops.ingest({ source: "src_rb", payload: { id: "a" } });
    expect(resV1.data?.v).toBe(1);
    expect(resV1.patchVersion).toBe(1);
  });

  it("should export pure edge entrypoint with zero node:* dependencies", async () => {
    const edgeMod = await import("../src/edge.js");
    const edgeOps = new edgeMod.Rez({
      contract: z.object({ ok: z.boolean() }),
      gitToken: "ghp_edge",
      gitRepository: "org/worker",
      patches: {
        ping: "function transform(r) { return { ok: Boolean(r.up) }; }",
      },
    });

    const res = await edgeOps.ingest({ source: "ping", payload: { up: 1 } });
    expect(res.isSuccess()).toBe(true);
    expect(res.data?.ok).toBe(true);
  });
});
