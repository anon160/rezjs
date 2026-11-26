import { generateObject, createProviderRegistry, LanguageModel } from "ai";
import { google, createGoogleGenerativeAI } from "@ai-sdk/google";
import { openai, createOpenAI } from "@ai-sdk/openai";
import { anthropic, createAnthropic } from "@ai-sdk/anthropic";
import { z } from "zod";
import type { QuickJSWASMModule } from "quickjs-emscripten";
import { executePatch, cleanPatchCode } from "./sandbox.js";

export const PatchResultSchema = z.object({
  patchCode: z.string().describe("Complete JavaScript function `function transform(raw) { ... }` that maps broken input to target schema."),
  commitMessage: z.string().describe("Informative Conventional Commit message, e.g. 'fix(feed): normalize gross_kg to number'"),
  prSummary: z.string().describe("Markdown summary explaining what fields drifted and how they were transformed"),
});

export type PatchResult = z.infer<typeof PatchResultSchema>;

function getEnv(key: string): string | undefined {
  return typeof process !== "undefined" ? process.env?.[key] : undefined;
}

/**
 * OpenCode-style unified multi-provider registry.
 * Connects first-party providers and OpenAI-compatible gateways under a single registry.
 */
export function createUnifiedModelRegistry() {
  return createProviderRegistry({
    google,
    openai,
    anthropic,
    // Universal OpenAI-compatible endpoints:
    openrouter: createOpenAI({
      baseURL: "https://openrouter.ai/api/v1",
      apiKey: getEnv("OPENROUTER_API_KEY") || "",
    }),
    deepseek: createOpenAI({
      baseURL: "https://api.deepseek.com/v1",
      apiKey: getEnv("DEEPSEEK_API_KEY") || "",
    }),
    groq: createOpenAI({
      baseURL: "https://api.groq.com/openai/v1",
      apiKey: getEnv("GROQ_API_KEY") || "",
    }),
    ollama: createOpenAI({
      baseURL: getEnv("OLLAMA_BASE_URL") || "http://localhost:11434/v1",
      apiKey: "ollama",
    }),
  });
}

export function hasConfiguredCredentials(
  modelOverride?: string | { apiKey?: string; baseURL?: string; [key: string]: any }
): boolean {
  if (typeof modelOverride === "object" && modelOverride !== null) {
    if (modelOverride.apiKey || modelOverride.baseURL) {
      return true;
    }
  }
  return Boolean(
    getEnv("GEMINI_API_KEY") ||
    getEnv("GOOGLE_GENERATIVE_AI_API_KEY") ||
    getEnv("GOOGLE_API_KEY") ||
    getEnv("OPENROUTER_API_KEY") ||
    getEnv("OPENAI_API_KEY") ||
    getEnv("ANTHROPIC_API_KEY") ||
    getEnv("DEEPSEEK_API_KEY") ||
    getEnv("GROQ_API_KEY") ||
    getEnv("OLLAMA_BASE_URL")
  );
}

const DEFAULT_MODELS: Record<string, string> = {
  google: "gemini-2.5-flash",
  openai: "gpt-4o",
  anthropic: "claude-3-5-sonnet-latest",
  openrouter: "google/gemini-2.5-flash",
  deepseek: "deepseek-chat",
  groq: "llama-3.3-70b-versatile",
  ollama: "qwen2.5-coder",
};

function inferProviderFromModelName(name: string): string {
  if (name.startsWith("gemini")) return "google";
  if (name.startsWith("claude")) return "anthropic";
  if (name.startsWith("gpt") || name.startsWith("o1") || name.startsWith("o3")) return "openai";
  if (name.startsWith("qwen") || name.startsWith("llama")) return "ollama";
  if (name.startsWith("deepseek")) return "deepseek";
  return "google";
}

function resolveWithExplicitApiKey(
  provider: string,
  modelName: string,
  apiKey: string,
  baseURL?: string
): LanguageModel {
  if (baseURL) {
    return createOpenAI({ baseURL, apiKey })(modelName);
  }
  switch (provider) {
    case "google":
      return createGoogleGenerativeAI({ apiKey })(modelName);
    case "openai":
      return createOpenAI({ apiKey })(modelName);
    case "anthropic":
      return createAnthropic({ apiKey })(modelName);
    case "openrouter":
      return createOpenAI({ baseURL: "https://openrouter.ai/api/v1", apiKey })(modelName);
    case "deepseek":
      return createOpenAI({ baseURL: "https://api.deepseek.com/v1", apiKey })(modelName);
    case "groq":
      return createOpenAI({ baseURL: "https://api.groq.com/openai/v1", apiKey })(modelName);
    case "ollama":
      return createOpenAI({
        baseURL: getEnv("OLLAMA_BASE_URL") || "http://localhost:11434/v1",
        apiKey: apiKey || "ollama",
      })(modelName);
    default:
      return createOpenAI({ apiKey })(modelName);
  }
}

/**
 * Resolves any model string or config object dynamically through the unified registry.
 * Supports explicit `apiKey` & `baseURL` for edge runtimes (Cloudflare Workers `env`) without `process.env`.
 */
export function resolveLanguageModel(
  modelOverride?: string | { model?: string; provider?: string; name?: string; fallback?: string; baseURL?: string; apiKey?: string }
): LanguageModel {
  if (typeof modelOverride === "object" && modelOverride !== null) {
    const requestedStr =
      modelOverride.model ||
      (modelOverride.provider && modelOverride.name ? `${modelOverride.provider}:${modelOverride.name}` : undefined);

    if (modelOverride.apiKey || modelOverride.baseURL) {
      let provider = modelOverride.provider;
      let modelName = modelOverride.name;

      if (requestedStr && requestedStr.includes(":")) {
        const idx = requestedStr.indexOf(":");
        provider = provider || requestedStr.slice(0, idx);
        modelName = modelName || requestedStr.slice(idx + 1);
      } else if (requestedStr) {
        modelName = modelName || requestedStr;
      }

      if (!provider && modelName) {
        provider = inferProviderFromModelName(modelName);
      }
      provider = provider || "google";
      modelName = modelName || DEFAULT_MODELS[provider] || "default";

      return resolveWithExplicitApiKey(
        provider,
        modelName,
        modelOverride.apiKey || "custom",
        modelOverride.baseURL
      );
    }

    if (modelOverride.provider && !requestedStr) {
      const defaultName = DEFAULT_MODELS[modelOverride.provider] || "gemini-2.5-flash";
      return resolveLanguageModel(`${modelOverride.provider}:${defaultName}`);
    }

    return resolveLanguageModel(requestedStr);
  }

  const registry = createUnifiedModelRegistry();
  const requested =
    modelOverride ||
    getEnv("REZ_MODEL") ||
    getEnv("AUTODATAOPS_MODEL") ||
    getEnv("RESILIENT_LLM_MODEL");

  if (requested) {
    if (requested.includes(":")) {
      return registry.languageModel(requested as any);
    }
    const provider = inferProviderFromModelName(requested);
    return registry.languageModel(`${provider}:${requested}` as any);
  }

  // Auto-detect based on available active API keys
  if (getEnv("GEMINI_API_KEY") || getEnv("GOOGLE_GENERATIVE_AI_API_KEY") || getEnv("GOOGLE_API_KEY")) {
    return registry.languageModel("google:gemini-2.5-flash");
  }
  if (getEnv("OPENROUTER_API_KEY")) {
    return registry.languageModel("openrouter:google/gemini-2.5-flash");
  }
  if (getEnv("OPENAI_API_KEY")) {
    return registry.languageModel("openai:gpt-4o");
  }
  if (getEnv("ANTHROPIC_API_KEY")) {
    return registry.languageModel("anthropic:claude-3-5-sonnet-latest");
  }
  if (getEnv("DEEPSEEK_API_KEY")) {
    return registry.languageModel("deepseek:deepseek-chat");
  }
  if (getEnv("GROQ_API_KEY")) {
    return registry.languageModel("groq:llama-3.3-70b-versatile");
  }
  if (getEnv("OLLAMA_BASE_URL")) {
    return registry.languageModel("ollama:qwen2.5-coder");
  }

  return registry.languageModel("google:gemini-2.5-flash");
}

function buildSystemPrompt(schemaName: string, fieldSpecs: Record<string, string>): string {
  const specLines = Object.entries(fieldSpecs).map(([name, type]) => `- ${name} (${type})`);
  return `You are an expert DataOps AI Infrastructure Mechanic.
An external vendor API feed broke due to schema drift.

Your job:
1. Generate a pure JavaScript function \`function transform(raw) { ... }\` that maps the broken JSON into the user's target contract.
2. Ensure all target fields are mapped and converted properly.
3. Unit conversions: convert lbs to kg (divide by 2.20462) if necessary.
4. Date conversions: normalize dates to YYYY-MM-DD.
5. Provide an informative Conventional Commit message and a Markdown PR summary.

TARGET CONTRACT SCHEMA — ${schemaName}:
${specLines.join("\n")}

Rules:
- Output valid ES2020 JavaScript with NO TypeScript type annotations and NO markdown fences.
- Do NOT use require(), import, or process.
`;
}

export interface SelfHealingResponse {
  success: boolean;
  patchCode: string;
  logs: string;
  patchResult?: PatchResult;
}

export async function runSelfHealingAgent(options: {
  brokenPayload: Record<string, any>;
  fieldSpecs?: Record<string, string>;
  schemaName?: string;
  validationError?: string;
  modelOverride?: string | Record<string, any>;
  quickjs?: QuickJSWASMModule;
}): Promise<SelfHealingResponse> {
  const {
    brokenPayload,
    fieldSpecs = {},
    schemaName = "DynamicContract",
    validationError = "Schema validation failed",
    modelOverride,
    quickjs,
  } = options;

  if (!hasConfiguredCredentials(modelOverride as any)) {
    return {
      success: false,
      patchCode: "",
      logs: "No LLM API key configured (set GEMINI_API_KEY, OPENROUTER_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, DEEPSEEK_API_KEY, GROQ_API_KEY, OLLAMA_BASE_URL, or pass model.apiKey). AI self-healing disabled.",
    };
  }

  try {
    const model = resolveLanguageModel(modelOverride as any);
    const systemPrompt = buildSystemPrompt(schemaName, fieldSpecs);

    const userPrompt = `BROKEN RAW PAYLOAD:
${JSON.stringify(brokenPayload, null, 2)}

VALIDATION ERROR:
${validationError}

TARGET SCHEMA: ${schemaName}
${JSON.stringify(fieldSpecs, null, 2)}

Synthesize the transform(raw) function, conventional commit message, and PR summary.`;

    // Generate structured PatchResult via Vercel AI SDK
    const { object: patchResult } = await generateObject({
      model,
      schema: PatchResultSchema,
      system: systemPrompt,
      prompt: userPrompt,
    });

    const cleanCode = cleanPatchCode(patchResult.patchCode);

    // Verify in WebAssembly QuickJS isolate sandbox
    const execRes = await executePatch(cleanCode, brokenPayload, fieldSpecs, 2000, quickjs);

    if (execRes.success) {
      return {
        success: true,
        patchCode: cleanCode,
        logs: `Self-healing succeeded: ${patchResult.commitMessage}`,
        patchResult,
      };
    } else {
      return {
        success: false,
        patchCode: "",
        logs: `Agent-generated patch failed sandbox verification: ${execRes.error}`,
      };
    }
  } catch (err: any) {
    return {
      success: false,
      patchCode: "",
      logs: `AI self-healing exception: ${err?.message || String(err)}`,
    };
  }
}
