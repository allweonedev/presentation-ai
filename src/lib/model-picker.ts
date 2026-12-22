import { env } from "@/env";
import { createLogger } from "@/lib/observability/logger";
import { ChatOpenAI } from "@langchain/openai";

export type ModelProvider =
  | "openai"
  | "openrouter"
  | "ollama"
  | "lmstudio"
  | "litellm";
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const LITELLM_FETCH_TIMEOUT_MS = 5_000;
const LITELLM_MODEL_LIST_LIMIT = 20;
const modelLogger = createLogger("model-picker");
const OLLAMA_BASE_URL = "http://localhost:11434";
const OLLAMA_TAGS_URL = `${OLLAMA_BASE_URL}/api/tags`;
const OLLAMA_PULL_URL = `${OLLAMA_BASE_URL}/api/pull`;
const LM_STUDIO_BASE_URL = "http://localhost:1234";
const LM_STUDIO_API_BASE_URL = `${LM_STUDIO_BASE_URL}/v1`;
const LM_STUDIO_MODELS_URLS = [
  `${LM_STUDIO_API_BASE_URL}/models`,
  `${LM_STUDIO_BASE_URL}/api/v0/models`,
] as const;

interface OllamaTagsResponse {
  models?: Array<{ name?: string }>;
}

interface OllamaPullProgressChunk {
  status?: string;
  error?: string;
  completed?: number;
  total?: number;
}

function extractLMStudioModelIds(payload: unknown): string[] {
  const candidateArrays: unknown[][] = [
    Array.isArray((payload as { data?: unknown[] } | null)?.data)
      ? ((payload as { data: unknown[] }).data ?? [])
      : [],
    Array.isArray((payload as { models?: unknown[] } | null)?.models)
      ? ((payload as { models: unknown[] }).models ?? [])
      : [],
    Array.isArray(payload) ? payload : [],
  ];

  const modelIds = candidateArrays.flatMap((candidates) =>
    candidates.flatMap((candidate) => {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
        return [];
      }

      const record = candidate as Record<string, unknown>;
      const modelId = [record.id, record.model, record.modelKey, record.name].find(
        (value) => typeof value === "string" && value.trim().length > 0,
      );

      return typeof modelId === "string" ? [modelId.trim()] : [];
    }),
  );

  return [...new Set(modelIds)];
}

function isModelProvider(value: string): value is ModelProvider {
  return (
    value === "openai" ||
    value === "openrouter" ||
    value === "ollama" ||
    value === "lmstudio" ||
    value === "litellm"
  );
}

/**
 * The LiteLLM proxy's OpenAI-compatible base URL (`.../v1`), built from
 * LITELLM_API_BASE whether or not it already ends in `/v1`.
 */
export function getLiteLLMBaseUrl(): string | null {
  const configured = env.LITELLM_API_BASE?.trim();
  if (!configured) {
    return null;
  }

  return `${configured.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1`;
}

function getLiteLLMHeaders(): Record<string, string> {
  const apiKey = env.LITELLM_API_KEY?.trim();
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

/**
 * Lists the model names the LiteLLM proxy serves for the configured key,
 * sorted and de-duplicated. Throws with a plain message when the proxy is
 * unreachable or rejects the key.
 */
export async function fetchLiteLLMModelIds(): Promise<string[]> {
  const baseUrl = getLiteLLMBaseUrl();
  if (!baseUrl) {
    throw new Error(
      "LITELLM_API_BASE is not set. Point it at your LiteLLM proxy, for example http://localhost:4000.",
    );
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/models`, {
      method: "GET",
      cache: "no-store",
      headers: getLiteLLMHeaders(),
      signal: AbortSignal.timeout(LITELLM_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(
      `Could not reach the LiteLLM proxy at ${baseUrl} (${error instanceof Error ? error.message : String(error)}). Check LITELLM_API_BASE and that the proxy is running.`,
    );
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error(
      `The LiteLLM proxy rejected the API key (${response.status}). Check LITELLM_API_KEY.`,
    );
  }

  if (!response.ok) {
    throw new Error(`LiteLLM proxy responded with ${response.status}`);
  }

  const payload = (await response.json()) as {
    data?: Array<{ id?: string }>;
  };
  const modelIds = (payload.data ?? [])
    .map((model) => model.id?.trim())
    .filter((id): id is string => Boolean(id));

  return [...new Set(modelIds)].sort();
}

function toOpenRouterModelId(modelId?: string): string {
  const trimmed = modelId?.trim() || "openai/gpt-4o-mini";
  return trimmed.includes("/") ? trimmed : `openai/${trimmed}`;
}

function resolveModelSelection(
  modelProviderOrModel: string,
  modelId?: string,
): {
  provider: ModelProvider;
  modelId?: string;
} {
  if (isModelProvider(modelProviderOrModel)) {
    return {
      provider: modelProviderOrModel,
      modelId,
    };
  }

  return {
    provider: "openai",
    modelId: modelProviderOrModel,
  };
}

async function fetchInstalledOllamaModels(): Promise<Set<string>> {
  const response = await fetch(OLLAMA_TAGS_URL, {
    method: "GET",
    cache: "no-store",
  });

  if (!response.ok) {
    throw new Error("Ollama is not available. Start Ollama and try again.");
  }

  const data = (await response.json()) as OllamaTagsResponse;
  const installedModels = new Set(
    (data.models ?? [])
      .map((model) => model.name?.trim())
      .filter((name): name is string => Boolean(name)),
  );

  return installedModels;
}

async function fetchInstalledLMStudioModels(): Promise<Set<string>> {
  let lastError: Error | null = null;
  let receivedResponse = false;

  for (const url of LM_STUDIO_MODELS_URLS) {
    try {
      const response = await fetch(url, {
        method: "GET",
        cache: "no-store",
      });

      if (!response.ok) {
        throw new Error(`LM Studio responded with ${response.status}`);
      }

      receivedResponse = true;
      const modelIds = extractLMStudioModelIds(await response.json());

      modelLogger.info("Fetched LM Studio model catalog", {
        provider: "lmstudio",
        source: url,
        count: modelIds.length,
      });

      return new Set(modelIds);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }

  if (receivedResponse) {
    return new Set();
  }

  throw new Error(
    lastError?.message ??
      "LM Studio is not available. Start LM Studio and try again.",
  );
}

async function ensureOllamaModelIsReady(modelId: string): Promise<void> {
  const installedModels = await fetchInstalledOllamaModels();
  if (installedModels.has(modelId)) {
    modelLogger.info("Ollama model already installed", {
      provider: "ollama",
      modelId,
    });
    return;
  }

  modelLogger.info("Ollama model missing; starting download", {
    provider: "ollama",
    modelId,
  });

  const response = await fetch(OLLAMA_PULL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: modelId,
      stream: true,
    }),
  });

  if (!response.ok) {
    throw new Error(
      `Failed to download Ollama model "${modelId}". Ensure Ollama is running and try again.`,
    );
  }

  if (!response.body) {
    throw new Error(
      `Ollama did not return a download stream for model "${modelId}".`,
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let lastStatus: string | undefined;
  const processProgressLine = (line: string): void => {
    let chunk: OllamaPullProgressChunk;
    try {
      chunk = JSON.parse(line) as OllamaPullProgressChunk;
    } catch (error) {
      modelLogger.warn("Failed to parse Ollama pull progress chunk", {
        provider: "ollama",
        modelId,
        line,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    if (chunk.error) {
      throw new Error(
        `Failed to download Ollama model "${modelId}": ${chunk.error}`,
      );
    }

    if (chunk.status) {
      lastStatus = chunk.status;
    }
  };

  while (true) {
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      processProgressLine(line);
    }
  }

  if (buffer.trim()) {
    processProgressLine(buffer.trim());
  }

  const refreshedModels = await fetchInstalledOllamaModels();
  if (!refreshedModels.has(modelId)) {
    throw new Error(
      `Ollama finished downloading "${modelId}" but the model is still unavailable. Last status: ${lastStatus ?? "unknown"}.`,
    );
  }

  modelLogger.info("Ollama model download completed", {
    provider: "ollama",
    modelId,
    lastStatus: lastStatus ?? "unknown",
  });
}

async function ensureLMStudioModelIsReady(modelId: string): Promise<void> {
  const availableModels = await fetchInstalledLMStudioModels();

  if (availableModels.has(modelId)) {
    modelLogger.info("LM Studio model is available", {
      provider: "lmstudio",
      modelId,
    });
    return;
  }

  if (availableModels.size === 0) {
    throw new Error(
      `LM Studio is running but no models are currently available. Load "${modelId}" in LM Studio and try again.`,
    );
  }

  throw new Error(
    `LM Studio model "${modelId}" is not available. Load it in LM Studio and make sure the local server is running.`,
  );
}

async function ensureLiteLLMModelIsReady(modelId: string): Promise<void> {
  const availableModels = await fetchLiteLLMModelIds();

  if (availableModels.includes(modelId)) {
    modelLogger.info("LiteLLM model is available", {
      provider: "litellm",
      modelId,
    });
    return;
  }

  if (availableModels.length === 0) {
    throw new Error(
      `The LiteLLM proxy lists no models for this key, so "${modelId}" cannot be used. Add a model to the proxy config or use a key that can reach one.`,
    );
  }

  const shown = availableModels.slice(0, LITELLM_MODEL_LIST_LIMIT).join(", ");
  const more =
    availableModels.length > LITELLM_MODEL_LIST_LIMIT
      ? ` and ${availableModels.length - LITELLM_MODEL_LIST_LIMIT} more`
      : "";

  throw new Error(
    `The LiteLLM proxy does not serve the model "${modelId}". Pick one it serves: ${shown}${more}.`,
  );
}

export function assertModelIsConfigured(
  modelProviderOrModel: string,
  modelId?: string,
) {
  const selection = resolveModelSelection(modelProviderOrModel, modelId);
  const selectedOpenAIModel = selection.modelId || "gpt-4o-mini";
  const selectedLocalModel = selection.modelId?.trim();

  if (selection.provider === "ollama" && !selectedLocalModel) {
    modelLogger.error("Model configuration failed", undefined, {
      provider: selection.provider,
      reason: "missing_model_id",
    });
    throw new Error("An Ollama model must be selected before continuing.");
  }

  if (selection.provider === "lmstudio" && !selectedLocalModel) {
    modelLogger.error("Model configuration failed", undefined, {
      provider: selection.provider,
      reason: "missing_model_id",
    });
    throw new Error("An LM Studio model must be selected before continuing.");
  }

  if (selection.provider === "litellm" && !getLiteLLMBaseUrl()) {
    modelLogger.error("Model configuration failed", undefined, {
      provider: selection.provider,
      reason: "missing_litellm_api_base",
    });
    throw new Error(
      "LITELLM_API_BASE is required when using a LiteLLM model. Point it at your LiteLLM proxy, for example http://localhost:4000.",
    );
  }

  if (selection.provider === "litellm" && !selectedLocalModel) {
    modelLogger.error("Model configuration failed", undefined, {
      provider: selection.provider,
      reason: "missing_model_id",
    });
    throw new Error("A LiteLLM model must be selected before continuing.");
  }

  if (selection.provider === "openrouter" && !env.OPENROUTER_API_KEY?.trim()) {
    modelLogger.error("Model configuration failed", undefined, {
      provider: selection.provider,
      modelId: toOpenRouterModelId(selection.modelId),
      reason: "missing_openrouter_api_key",
    });
    throw new Error(
      `OPENROUTER_API_KEY is required when using the OpenRouter model "${toOpenRouterModelId(selection.modelId)}".`,
    );
  }

  if (
    selection.provider === "openai" &&
    !env.OPENAI_API_KEY?.trim() &&
    !env.OPENROUTER_API_KEY?.trim()
  ) {
    modelLogger.error("Model configuration failed", undefined, {
      provider: selection.provider,
      modelId: selectedOpenAIModel,
      reason: "missing_openai_api_key",
    });
    throw new Error(
      `OPENAI_API_KEY (or OPENROUTER_API_KEY) is required when using the model "${selectedOpenAIModel}".`,
    );
  }

  modelLogger.info("Model configuration validated", {
    provider: selection.provider,
    modelId:
      selection.provider === "openai"
        ? selectedOpenAIModel
        : selectedLocalModel || undefined,
  });
}

export async function ensureModelIsReady(
  modelProviderOrModel: string,
  modelId?: string,
) {
  const selection = resolveModelSelection(modelProviderOrModel, modelId);
  if (!selection.modelId) {
    return;
  }

  if (selection.provider === "ollama") {
    await ensureOllamaModelIsReady(selection.modelId);
    return;
  }

  if (selection.provider === "lmstudio") {
    await ensureLMStudioModelIsReady(selection.modelId);
    return;
  }

  if (selection.provider === "litellm") {
    await ensureLiteLLMModelIsReady(selection.modelId);
  }
}

/**
 * Centralized model picker for LangChain-based presentation routes.
 * Supports OpenAI and OpenAI-compatible local endpoints.
 */
export function modelPicker(modelProviderOrModel: string, modelId?: string) {
  const selection = resolveModelSelection(modelProviderOrModel, modelId);

  if (selection.provider === "lmstudio") {
    if (!selection.modelId) {
      throw new Error("An LM Studio model must be selected before continuing.");
    }

    modelLogger.info("Creating LM Studio model client", {
      provider: selection.provider,
      modelId: selection.modelId,
      baseUrl: LM_STUDIO_API_BASE_URL,
    });

    return new ChatOpenAI({
      model: selection.modelId,
      apiKey: "lmstudio",
      configuration: {
        baseURL: LM_STUDIO_API_BASE_URL,
      },
    });
  }

  if (selection.provider === "ollama") {
    if (!selection.modelId) {
      throw new Error("An Ollama model must be selected before continuing.");
    }

    modelLogger.info("Creating Ollama model client", {
      provider: selection.provider,
      modelId: selection.modelId,
      baseUrl: `${OLLAMA_BASE_URL}/v1`,
    });

    return new ChatOpenAI({
      model: selection.modelId,
      apiKey: "ollama",
      configuration: {
        baseURL: `${OLLAMA_BASE_URL}/v1`,
      },
    });
  }

  if (selection.provider === "litellm") {
    const baseUrl = getLiteLLMBaseUrl();
    if (!baseUrl) {
      throw new Error(
        "LITELLM_API_BASE is required when using a LiteLLM model.",
      );
    }

    if (!selection.modelId) {
      throw new Error("A LiteLLM model must be selected before continuing.");
    }

    const liteLLMApiKey = env.LITELLM_API_KEY?.trim();

    modelLogger.info("Creating LiteLLM model client", {
      provider: selection.provider,
      modelId: selection.modelId,
      baseUrl,
      hasApiKey: Boolean(liteLLMApiKey),
    });

    return new ChatOpenAI({
      model: selection.modelId,
      // The OpenAI SDK needs a key even when the proxy runs without one.
      apiKey: liteLLMApiKey || "litellm",
      configuration: {
        baseURL: baseUrl,
      },
      // The proxy may route the alias to any provider; let it drop the
      // parameters that provider does not accept instead of failing.
      modelKwargs: {
        drop_params: true,
      },
    });
  }

  if (selection.provider === "openrouter") {
    const openRouterModel = toOpenRouterModelId(selection.modelId);
    const openRouterApiKey = env.OPENROUTER_API_KEY?.trim();

    modelLogger.info("Creating OpenRouter model client", {
      provider: selection.provider,
      modelId: openRouterModel,
      hasApiKey: Boolean(openRouterApiKey),
    });

    return new ChatOpenAI({
      model: openRouterModel,
      ...(openRouterApiKey ? { apiKey: openRouterApiKey } : {}),
      configuration: {
        baseURL: OPENROUTER_BASE_URL,
      },
    });
  }

  const selectedOpenAIModel = selection.modelId || "gpt-4o-mini";
  const openAIApiKey = env.OPENAI_API_KEY?.trim();
  const openRouterApiKey = env.OPENROUTER_API_KEY?.trim();

  if (!openAIApiKey && openRouterApiKey) {
    const openRouterModel = toOpenRouterModelId(selectedOpenAIModel);
    modelLogger.info("Creating OpenRouter fallback model client", {
      provider: "openrouter",
      modelId: openRouterModel,
    });

    return new ChatOpenAI({
      model: openRouterModel,
      apiKey: openRouterApiKey,
      configuration: {
        baseURL: OPENROUTER_BASE_URL,
      },
    });
  }

  modelLogger.info("Creating OpenAI model client", {
    provider: selection.provider,
    modelId: selectedOpenAIModel,
    hasApiKey: Boolean(openAIApiKey),
  });

  return new ChatOpenAI({
    model: selectedOpenAIModel,
    ...(openAIApiKey ? { apiKey: openAIApiKey } : {}),
  });
}
