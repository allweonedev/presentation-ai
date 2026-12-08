import type { ImageAspectRatio } from "@/constants/image-models";

const OPENROUTER_IMAGES_URL = "https://openrouter.ai/api/v1/images";
const OPENROUTER_IMAGE_TIMEOUT_MS = 120_000;
const DEFAULT_OPENROUTER_IMAGE_MODEL = "openai/gpt-image-2";

const MODEL_ALIASES: Record<string, string> = {
  "fal-ai/flux-2/flash": "black-forest-labs/flux-3-image-klein",
  "fal-ai/flux-2/turbo": "black-forest-labs/flux-3-image-klein",
  "fal-ai/flux/dev": "black-forest-labs/flux-3-image",
  "fal-ai/flux-2": "black-forest-labs/flux-3-image",
  "fal-ai/flux-2-pro": "black-forest-labs/flux-3-1-image",
  "fal-ai/nano-banana-2": "google/gemini-3.1-flash-lite-image",
  "fal-ai/nano-banana-pro": "google/gemini-3-pro-image",
  "black-forest-labs/FLUX1.1-pro": "black-forest-labs/flux-3-1-image",
  "black-forest-labs/FLUX.1-schnell": "black-forest-labs/flux-3-image-klein",
  "black-forest-labs/FLUX.1-schnell-Free": "black-forest-labs/flux-3-image-klein",
  "black-forest-labs/FLUX.1-pro": "black-forest-labs/flux-3-image",
  "black-forest-labs/FLUX.1-dev": "black-forest-labs/flux-3-image",
};

export function resolveOpenRouterImageModel(model?: string): string {
  if (!model) return DEFAULT_OPENROUTER_IMAGE_MODEL;
  if (model in MODEL_ALIASES) {
    return MODEL_ALIASES[model] ?? DEFAULT_OPENROUTER_IMAGE_MODEL;
  }
  return model.includes("/") ? model : DEFAULT_OPENROUTER_IMAGE_MODEL;
}

type OpenRouterImageResponse = {
  data?: Array<{ b64_json?: string; url?: string }>;
  error?: { message?: string };
};

export async function generateOpenRouterImage({
  apiKey,
  prompt,
  model,
  aspectRatio = "16:9",
}: {
  apiKey: string;
  prompt: string;
  model?: string;
  aspectRatio?: ImageAspectRatio;
}): Promise<Uint8Array> {
  const response = await fetch(OPENROUTER_IMAGES_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: resolveOpenRouterImageModel(model),
      prompt,
      aspect_ratio: aspectRatio,
      response_format: "b64_json",
    }),
    signal: AbortSignal.timeout(OPENROUTER_IMAGE_TIMEOUT_MS),
  });

  if (!response.ok) {
    const body = (await response
      .json()
      .catch(() => null)) as OpenRouterImageResponse | null;
    const detail = body?.error?.message;
    throw new Error(
      `OpenRouter image generation failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
    );
  }

  const result = (await response.json()) as OpenRouterImageResponse;
  const entry = result.data?.[0];

  if (entry?.b64_json) {
    return Uint8Array.from(Buffer.from(entry.b64_json, "base64"));
  }

  if (entry?.url) {
    const imageResponse = await fetch(entry.url, {
      signal: AbortSignal.timeout(OPENROUTER_IMAGE_TIMEOUT_MS),
    });
    if (!imageResponse.ok) {
      throw new Error("Failed to download image from OpenRouter");
    }
    return new Uint8Array(await imageResponse.arrayBuffer());
  }

  throw new Error("OpenRouter did not return an image");
}
