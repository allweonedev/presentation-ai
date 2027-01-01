import { createLogger } from "@/lib/observability/logger";

export const OLLAMA_BASE_URL = "http://localhost:11434";
const LM_STUDIO_BASE_URL = "http://localhost:1234";
export const LM_STUDIO_API_BASE_URL = `${LM_STUDIO_BASE_URL}/v1`;
const logger = createLogger("local-models");

interface LocalModel {
  id: string;
  name: string;
}

interface LMStudioModel {
  key?: string;
  display_name?: string;
  loaded_instances?: Array<{ id?: string }>;
}

async function fetchCatalog(url: string) {
  const response = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(2_500),
  });
  if (!response.ok) {
    throw new Error(`Model catalog responded with ${response.status}`);
  }
  const catalog = await response.json();
  if (catalog.error != null) {
    throw new Error("The local server could not list its models.");
  }
  return catalog;
}

export async function listOllamaModels(): Promise<LocalModel[]> {
  const catalog = await fetchCatalog(`${OLLAMA_BASE_URL}/api/tags`);
  // Only a successful listing can tell us that a download is necessary.
  if (!Array.isArray(catalog.models)) {
    throw new Error("Ollama did not return a model list.");
  }
  return catalog.models.map(({ name }: { name: string }) => {
    const id = name.trim();
    if (!id) throw new Error("Ollama returned an unnamed model.");
    return { id, name: id };
  });
}

function loadedModels(models: LMStudioModel[]): LocalModel[] {
  return models.flatMap((model) =>
    (model.loaded_instances ?? []).flatMap((instance) => {
      const id = instance.id?.trim();
      if (!id) return [];
      const name = model.display_name?.trim() || model.key?.trim() || id;
      return [{ id, name }];
    }),
  );
}

function compatibleModels(payload: unknown): LocalModel[] {
  const catalog = payload as { data?: unknown[]; models?: unknown[] };
  const rows = Array.isArray(payload)
    ? payload
    : (catalog.data ?? catalog.models);
  if (!Array.isArray(rows)) {
    throw new Error("LM Studio did not return a model list.");
  }
  return rows.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const model = row as Record<string, unknown>;
    const id = [model.id, model.model, model.modelKey, model.name]
      .find(
        (value): value is string => typeof value === "string" && !!value.trim(),
      )
      ?.trim();
    return id ? [{ id, name: id }] : [];
  });
}

export async function listLMStudioModels(
  selectedId?: string,
): Promise<LocalModel[]> {
  const sources = [
    { url: `${LM_STUDIO_BASE_URL}/api/v1/models`, native: true },
    { url: `${LM_STUDIO_API_BASE_URL}/models`, native: false },
    { url: `${LM_STUDIO_BASE_URL}/api/v0/models`, native: false },
  ];
  let available: LocalModel[] | undefined;
  for (const { url, native } of sources) {
    try {
      const catalog = await fetchCatalog(url);
      const models = native
        ? loadedModels(catalog.models)
        : compatibleModels(catalog);
      if (
        models.length &&
        (!selectedId || models.some((m) => m.id === selectedId))
      ) {
        return models;
      }
      if (!available?.length) available = models;
    } catch (error) {
      logger.warn("Unable to list LM Studio models", {
        url,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (available) return available;
  throw new Error("LM Studio is not available. Start LM Studio and try again.");
}
