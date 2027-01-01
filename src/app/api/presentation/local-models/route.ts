import { listLMStudioModels, listOllamaModels } from "@/lib/local-models";
import { createLogger } from "@/lib/observability/logger";
import { auth } from "@/server/auth";
import { NextResponse } from "next/server";

const routeLogger = createLogger("api:presentation-local-models");

async function discover(provider: "ollama" | "lmstudio") {
  try {
    const models =
      provider === "ollama"
        ? await listOllamaModels()
        : await listLMStudioModels();
    const seen = new Set<string>();
    return models.flatMap(({ id, name }) => {
      if (seen.has(id)) return [];
      seen.add(id);
      return [{ id: `${provider}-${id}`, name, provider }];
    });
  } catch (error) {
    routeLogger.warn("Failed to fetch local models", {
      provider,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

export async function GET() {
  const session = await auth();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const [ollama, lmStudio] = await Promise.all([
    discover("ollama"),
    discover("lmstudio"),
  ]);
  return NextResponse.json(
    { models: [...ollama, ...lmStudio] },
    { headers: { "Cache-Control": "no-store" } },
  );
}
