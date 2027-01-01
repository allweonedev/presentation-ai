import { env } from "@/env";
import {
  LM_STUDIO_API_BASE_URL,
  OLLAMA_BASE_URL,
  listLMStudioModels,
  listOllamaModels,
} from "@/lib/local-models";
import { createLogger } from "@/lib/observability/logger";
import { ChatOpenAI } from "@langchain/openai";

export type ModelProvider =
  | "openai"
  | "openrouter"
  | "xindu"
  | "ollama"
  | "lmstudio";
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const modelLogger = createLogger("model-picker");
const OLLAMA_PULL_URL = `${OLLAMA_BASE_URL}/api/pull`;

interface OllamaPullProgressChunk {
  status?: string;
  error?: string;
  completed?: number;
  total?: number;
}

function isModelProvider(value: string): value is ModelProvider {
  return (
    value === "openai" ||
    value === "openrouter" ||
    value === "xindu" ||
    value === "ollama" ||
    value === "lmstudio"
  );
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

async function ensureOllamaModelIsReady(modelId: string): Promise<void> {
  const installedModels = await listOllamaModels();
  if (installedModels.some((model) => model.id === modelId)) {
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

  const refreshedModels = await listOllamaModels();
  if (!refreshedModels.some((model) => model.id === modelId)) {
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
  const availableModels = await listLMStudioModels(modelId);

  if (availableModels.some((model) => model.id === modelId)) {
    modelLogger.info("LM Studio model is available", {
      provider: "lmstudio",
      modelId,
    });
    return;
  }

  if (availableModels.length === 0) {
    throw new Error(
      `LM Studio is running but no models are currently available. Load "${modelId}" in LM Studio and try again.`,
    );
  }

  throw new Error(
    `LM Studio model "${modelId}" is not available. Load it in LM Studio and make sure the local server is running.`,
  );
}

function gatewayKey(provider: "openrouter" | "xindu") {
  const variable =
    provider === "xindu" ? "XINDU_API_KEY" : "OPENROUTER_API_KEY";
  const key = env[variable]?.trim();
  if (!key) {
    throw new Error(`${variable} is required when using ${provider}.`);
  }
  return key;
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

  if (selection.provider === "openrouter" || selection.provider === "xindu") {
    gatewayKey(selection.provider);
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

  if (selection.provider === "xindu") {
    const model = selection.modelId?.trim() || "gpt-6.3-astra";
    return new ChatOpenAI({
      model,
      apiKey: gatewayKey("xindu"),
      useResponsesApi: model === "gpt-6.3-astra",
      configuration: { baseURL: "https://xindu.xyz/v1" },
    });
  }

  if (selection.provider === "openrouter") {
    const openRouterModel = toOpenRouterModelId(selection.modelId);
    const openRouterApiKey = gatewayKey("openrouter");

    modelLogger.info("Creating OpenRouter model client", {
      provider: selection.provider,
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
