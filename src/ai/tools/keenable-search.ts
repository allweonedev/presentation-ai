export interface SearchEnvironment {
  KEENABLE_API_KEY?: string;
  WEB_SEARCH_PROVIDER?: string;
}

export const WEB_SEARCH_MAX_RESULTS = 5;

export function resolveWebSearchProvider(
  settings: SearchEnvironment,
): "keenable" | "tavily" {
  if (settings.WEB_SEARCH_PROVIDER === "tavily") return "tavily";
  if (settings.WEB_SEARCH_PROVIDER === "keenable") return "keenable";
  return settings.KEENABLE_API_KEY?.trim() ? "keenable" : "tavily";
}

export async function searchKeenable(query: string, apiKey: string) {
  const response = await fetch("https://api.keenable.ai/v1/search", {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": apiKey,
    },
    body: JSON.stringify({
      query,
      max_results: WEB_SEARCH_MAX_RESULTS,
      mode: "realtime",
      snippet_max_length: Math.min(
        10000,
        Math.max(180, Math.floor(10000 / WEB_SEARCH_MAX_RESULTS)),
      ),
      disable_cards: true,
    }),
  });

  if (!response.ok) {
    throw new Error("Keenable search failed with status " + response.status);
  }

  const payload: unknown = await response.json();
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("results" in payload) ||
    !Array.isArray(payload.results)
  ) {
    throw new Error("Keenable search returned no results array");
  }

  const results = payload.results
    .filter(
      (item: unknown): item is Record<string, unknown> =>
        typeof item === "object" && item !== null && !Array.isArray(item),
    )
    .slice(0, WEB_SEARCH_MAX_RESULTS)
    .map((item: Record<string, unknown>) => ({
      title: typeof item.title === "string" ? item.title : "",
      url: typeof item.url === "string" ? item.url : "",
      content: typeof item.snippet === "string" ? item.snippet : "",
    }));

  return { query, results };
}
