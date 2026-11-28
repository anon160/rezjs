# Rez (`rezjs`)

[![CI](https://github.com/anon160/rezjs/actions/workflows/ci.yml/badge.svg)](https://github.com/anon160/rezjs/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)
[![npm version](https://img.shields.io/npm/v/rezjs.svg)](https://www.npmjs.com/package/rezjs)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org/)

> **The automated immune system for third-party webhooks and API feeds.**  
> When external partner schemas drift or break, Rez intercepts the failure, uses multi-provider AI to synthesize a TypeScript repair patch, proves it inside an isolated WebAssembly QuickJS sandbox (<1ms), and opens a Git Pull Request for human review.

**Git is the single source of truth.** No bespoke dashboards, no separate database, no un-sandboxed `eval()` in production. Patches are saved as versioned TypeScript files in `patches/` and reviewed via standard GitHub Pull Requests.

---

## 🏛️ How It Works

```mermaid
flowchart TD
    A["Incoming Vendor Payload (Webhook / API Feed)"] --> B{"Matches Zod Contract?"}
    B -- "Yes (Clean)" --> C["Deliver Clean Data (200 OK)"]
    B -- "No (Schema Drift)" --> D{"Active Patch in Catalog?"}
    D -- "Approved Patch Exists" --> E["Execute Patch in QuickJS WASM (<1ms)"]
    E --> F["Deliver Normalized Data"]
    D -- "New Drift / Unseen" --> G["AI Synthesizes TypeScript Transform"]
    G --> H["Verify in WebAssembly QuickJS Sandbox"]
    H -- "Fails Sandbox" --> I["Quarantine to DLQ (HEALING_FAILED)"]
    H -- "Passes Sandbox" --> J["Universal GitOps: Branch & Commit (GitHub REST API / Git)"]
    J --> K["Open GitHub Pull Request for Review"]
    K --> L["Quarantine Payload (PENDING_GIT_REVIEW)"]
```

1. **Fast-Path**: If a pre-approved patch exists in the catalog, it runs in **< 1ms** inside a WebAssembly QuickJS isolate.
2. **Contract Enforcement**: Incoming JSON is validated against your user-defined Zod schema contracts.
3. **AI Drift Interception**: When a vendor renames a field, changes date formats, or alters types, the multi-provider AI engine generates a `transform(raw)` mapping.
4. **WASM Sandboxing**: The generated patch is executed in an in-process WebAssembly isolate (QuickJS). It has **zero** filesystem access, **zero** network access, strict 8MB memory quotas, and CPU deadline timers.
5. **Universal GitOps Review**: The patch is committed to an isolated review branch (`rez-patch/...`) and an audited GitHub Pull Request is opened via standard HTTPS fetch (GitHub REST API) with fallback to local Git. Works identically in Cloudflare Workers and local Node.js.
6. **Payload Quarantine**: The drifted payload is safely quarantined (`status: "PENDING_GIT_REVIEW"`) with PR metadata attached for your Dead Letter Queue (DLQ). Once an engineer clicks **Merge** on GitHub, CI/CD deploys the patch and it becomes active for all future payloads.

---

## 🚀 Key Features

* **🌐 Single Unified Architecture**: One codebase that runs identically in Node.js, Bun, Cloudflare Workers, Vercel Edge, and AWS Lambda with zero code duplication.
* **🐙 Universal GitOps Review**: Creates review branches, commits patch files, and opens GitHub Pull Requests directly over HTTPS (GitHub REST API) with zero reliance on `child_process` or local git CLI, plus offline local Git fallback.
* **🔒 WebAssembly QuickJS Sandboxing**: Executes AI-generated code securely in-process with mathematical runtime isolation (<1ms). No Docker daemon required.
* **🧠 Multi-Provider AI Registry**: Connect to Google, OpenAI, Anthropic, OpenRouter, DeepSeek, Groq, or local Ollama instances through a single unified API.
* **⚡ Hot-Patch Fast Path**: Pre-approved patches execute from memory in <0.1ms with zero filesystem or database roundtrips.
* **📦 Multi-Format Ingestion**: Automatically parses and normalizes **JSON, CSV, TSV, XML, YAML, key-value/logfmt, and raw text** into strict Zod contracts.
* **📚 Vendor Docs & Changelog Context**: Optionally pass `docsUrl` (HTML/Markdown/OpenAPI) or a custom `resolveDocs` hook to guide AI healing on semantic drift.
* **⚙️ Type-Safe `defineConfig`**: Modern configuration discovery (`rez.config.ts`) with full TypeScript autocomplete.

---

## 📦 Installation

```bash
npm install rezjs zod
```

Requirements: Node.js `>= 20.0.0` and a local Git repository (`git init`).

---

## ⚡ Quick Start

### 1. Create `rez.config.ts`

Add a configuration file in your project root:

```typescript
import { defineConfig } from "rezjs";
import { z } from "zod";

export default defineConfig({
  // 1. Model & Provider Configuration
  model: {
    provider: "google", // "google" | "openai" | "anthropic" | "openrouter" | "deepseek" | "groq" | "ollama"
  },

  // 2. Mandatory Git Ledger Configuration
  git: {
    baseBranch: "main",
    patchDir: "patches",
    autoPush: false,               // Set true (or set GITHUB_TOKEN) to push branches automatically
    createPullRequest: true,        // Opens PR via Octokit when GITHUB_TOKEN is present
  },

  // 3. User-Defined Schema Contracts
  contracts: {
    LogisticsShipment: z.object({
      container_id: z.string(),
      carrier_name: z.string(),
      status: z.enum(["IN_TRANSIT", "DELIVERED", "DELAYED", "EXCEPTION"]),
      origin_port: z.string(),
      destination_port: z.string(),
      weight_kg: z.number().positive(),
      eta_date: z.string(),
    }),

    FinancialTransaction: z.object({
      transaction_id: z.string(),
      amount: z.number().positive(),
      currency: z.string(),
    }),
  },
});
```

### 2. Ingest Payloads in Webhooks or API Handlers

```typescript
import { rez } from "rezjs";

// Inside any webhook route (Express, Fastify, Next.js, Lambda, etc.)
app.post("/webhooks/carrier-feed", async (req, res) => {
  const result = await rez.ingest({
    source: "vendor_maersk",
    schema: "LogisticsShipment", // Resolves contract from rez.config.ts
    payload: req.body,
  });

  // If schema drift was intercepted:
  if (result.isQuarantined()) {
    console.warn(`[DRIFT] Quarantined! Created Git branch: ${result.reviewBranch}`);
    if (result.prUrl) console.warn(`[PR] GitHub Pull Request: ${result.prUrl}`);

    // Route broken payload to SQS / Kafka Dead Letter Queue (DLQ) with PR link
    await dlq.push(req.body, {
      reviewBranch: result.reviewBranch,
      prUrl: result.prUrl,
      patchFile: result.patchFile,
    });

    return res.status(202).json({
      status: "quarantined",
      reviewBranch: result.reviewBranch,
      prUrl: result.prUrl,
    });
  }

  // Guaranteed valid, normalized data matching your contract:
  await db.shipments.insert(result.data);
  return res.status(200).json({ status: "success", data: result.data });
});
```

### 3. Serverless Edge & Cloudflare Workers

Because `rezjs` is built on universal Web Standards and REST-based GitOps, the exact same code runs in Cloudflare Workers, Vercel Edge, and AWS Lambda with zero modifications:

```typescript
// worker.ts (Cloudflare Workers / Hono)
import { Rez } from "rezjs";
import { z } from "zod";

const ShipmentContract = z.object({
  container_id: z.string(),
  weight_kg: z.number(),
  status: z.string(),
});

export default {
  async fetch(request: Request, env: any): Promise<Response> {
    const rez = new Rez({
      contract: ShipmentContract,
      gitToken: env.GITHUB_TOKEN,
      gitRepository: env.GITHUB_REPOSITORY, // "owner/repo"
    });

    const payload = await request.json();
    const result = await rez.ingest({ source: "vendor_feed", payload });

    if (result.isQuarantined()) {
      // Schema drift intercepted & PR automatically opened on GitHub!
      return Response.json({
        status: "quarantined",
        prUrl: result.prUrl,
        branch: result.reviewBranch,
      }, { status: 202 });
    }

    return Response.json({ status: "success", data: result.data });
  },
};
```

---

## 💡 Programmatic Usage & Custom Instances

You can also instantiate `Rez` programmatically with custom Zod contracts:

```typescript
import { Rez } from "rezjs";
import { z } from "zod";

const OrderSchema = z.object({
  order_id: z.string(),
  total_usd: z.number().positive(),
  status: z.enum(["PENDING", "COMPLETED"]),
});

const instance = new Rez({
  contract: OrderSchema,
  model: { provider: "deepseek" }, // Override provider per instance
});

const result = await instance.ingest({
  source: "shopify_webhook",
  payload: rawPayload,
});

if (result.isSuccess()) {
  console.log("Processed order:", result.data.order_id);
}
```

---

## 📦 Multi-Format Ingestion & Vendor Docs

Rez isn't limited to JSON—`ingest()` accepts raw **CSV, TSV, XML, YAML, key-value/logfmt, JSON, and plain text** strings (auto-detected by default, or set explicitly via `format`).

You can also pass `docsUrl` (HTML pages are automatically converted to clean Markdown) or a custom `resolveDocs` hook so the AI has your vendor's changelog/API docs when semantic drift occurs:

```typescript
import { Rez } from "rezjs";
import { z } from "zod";

const ShipmentSchema = z.object({
  container_id: z.string(),
  weight_kg: z.number().positive(),
});

const rez = new Rez({
  contract: ShipmentSchema,
  docsUrl: "https://vendor.example.com/api-changelog",
});

// Ingest CSV, XML, YAML, logfmt, or raw text
const result = await rez.ingest({
  source: "vendor_csv_feed",
  format: "csv", // "auto" | "json" | "csv" | "tsv" | "xml" | "yaml" | "kv" | "text"
  payload: `cntr_no,gross_lbs\nMSKU100,2204.62`,
  // Optional per-call override or custom search/RAG hook:
  resolveDocs: async ({ source, validationError }) =>
    `Vendor ${source} switched weight units to lbs (${validationError})`,
});
```

---

## 🔒 Security: WebAssembly Sandbox

Most "self-healing" AI libraries run unvetted code using `eval()` or child processes. In production, this introduces catastrophic Remote Code Execution (RCE) vulnerabilities.

Rez compiles the **QuickJS** JavaScript engine into **WebAssembly** (`quickjs-emscripten`):

| Property | WebAssembly QuickJS Isolate | Node.js `eval()` / `vm` | Docker Containers |
| :--- | :--- | :--- | :--- |
| **Filesystem Access** | ❌ Blocked (0 access) | ⚠️ Unsafe (escapable) | ⚠️ Shared host mounts |
| **Network Access** | ❌ Blocked (0 access) | ⚠️ Full access | ⚠️ Needs bridge network |
| **Process Globals (`process.env`)** | ❌ None | ⚠️ Full access | ⚠️ Leaks container env |
| **Execution Overhead** | **~0.2 ms** | < 0.1 ms | > 1,500 ms (cold start) |
| **Production-Safe** | ✅ Yes | ❌ Security hazard | ⚠️ Heavy infrastructure |

---

## 🌐 Supported Providers

Rez connects to first-party providers and OpenAI-compatible gateways through a single unified registry:

* **Google** (`google`)
* **OpenAI** (`openai`)
* **Anthropic** (`anthropic`)
* **OpenRouter** (`openrouter`)
* **DeepSeek** (`deepseek`)
* **Groq** (`groq`)
* **Ollama** (`ollama`) / Custom OpenAI-compatible endpoints

Configure credentials via standard environment variables:
```bash
GEMINI_API_KEY="your-key"
# or OPENAI_API_KEY, ANTHROPIC_API_KEY, OPENROUTER_API_KEY, DEEPSEEK_API_KEY, GROQ_API_KEY, OLLAMA_BASE_URL
GITHUB_TOKEN="ghp_xxx"               # Optional: For automated remote push & PR creation
GITHUB_REPOSITORY="owner/repo"       # Optional: GitHub repo slug
```

---

## 🧪 Testing

Run unit tests via Vitest:
```bash
npm test
```

Run the end-to-end integration suite:
```bash
npm run e2e
```

Compile TypeScript definitions:
```bash
npm run build
```

---

## 📄 License

[Apache 2.0](LICENSE) © Rez Contributors.
