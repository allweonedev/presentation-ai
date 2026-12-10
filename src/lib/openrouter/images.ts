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
  data?: Array<{ b64_json?: string; url?: string; media_type?: string }>;
  error?: { message?: string };
};

export type OpenRouterImageResult = {
  bytes: Uint8Array;
  extension: "png" | "jpg" | "webp";
  mimeType: string;
};

function formatFromMediaType(mediaType?: string | null): {
  extension: "png" | "jpg" | "webp";
  mimeType: string;
} | null {
  const normalized = mediaType?.split(";")[0]?.trim().toLowerCase();
  if (normalized === "image/png") {
    return { extension: "png", mimeType: "image/png" };
  }
  if (normalized === "image/jpeg" || normalized === "image/jpg") {
    return { extension: "jpg", mimeType: "image/jpeg" };
  }
  if (normalized === "image/webp") {
    return { extension: "webp", mimeType: "image/webp" };
  }
  return null;
}

function formatFromBytes(bytes: Uint8Array): {
  extension: "png" | "jpg" | "webp";
  mimeType: string;
} {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { extension: "png", mimeType: "image/png" };
  }

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { extension: "jpg", mimeType: "image/jpeg" };
  }

  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) {
    return { extension: "webp", mimeType: "image/webp" };
  }

  throw new Error("OpenRouter returned an unsupported or unrecognized image format");
}

function resolveImageFormat(
  bytes: Uint8Array,
  mediaType?: string | null,
): { extension: "png" | "jpg" | "webp"; mimeType: string } {
  return formatFromMediaType(mediaType) ?? formatFromBytes(bytes);
}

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
}): Promise<OpenRouterImageResult> {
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
    const bytes = Uint8Array.from(Buffer.from(entry.b64_json, "base64"));
    return {
      bytes,
      ...resolveImageFormat(bytes, entry.media_type),
    };
  }

  if (entry?.url) {
    const imageResponse = await fetch(entry.url, {
      signal: AbortSignal.timeout(OPENROUTER_IMAGE_TIMEOUT_MS),
    });
    if (!imageResponse.ok) {
      throw new Error("Failed to download image from OpenRouter");
    }
    const bytes = new Uint8Array(await imageResponse.arrayBuffer());
    return {
      bytes,
      ...resolveImageFormat(bytes, entry.media_type ?? imageResponse.headers.get("content-type")),
    };
  }

  throw new Error("OpenRouter did not return an image");
}
