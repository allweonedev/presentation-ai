"use server";

import { utapi } from "@/app/api/uploadthing/core";
import {
  DEFAULT_IMAGE_MODEL,
  getFalImageGenerationInput,
  type ImageAspectRatio,
  type ImageModelList,
} from "@/constants/image-models";
import { env } from "@/env";
import { requireOptionalIntegration } from "@/lib/env/optional-integrations";
import { generateOpenRouterImage } from "@/lib/openrouter/images";
import {
  generatePixelRouterImage,
  PixelRouterRejection,
} from "@/lib/pixelrouter/images";
import { auth } from "@/server/auth";
import { db } from "@/server/db";
import { fal } from "@fal-ai/client";
import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { UTFile } from "uploadthing/server";

async function persistImageBytes(
  imageBytes: Uint8Array,
  prompt: string,
  userId: string,
  filePrefix: string,
  extension = "png",
  mimeType = "image/png",
  imageId?: string,
) {
  const filename = `${filePrefix}_${Date.now()}.${extension}`;
  const utFile = new UTFile([new Uint8Array(imageBytes)], filename, {
    type: mimeType,
  });
  const uploadResult = await utapi.uploadFiles([utFile]);

  if (!uploadResult[0]?.data?.ufsUrl) {
    throw new Error("Failed to upload generated image");
  }

  const upload = uploadResult[0].data;
  try {
    return await db.generatedImage.create({
      data: {
        ...(imageId && { id: imageId }),
        url: upload.ufsUrl,
        prompt,
        userId,
      },
    });
  } catch (error) {
    if (!imageId) throw error;
    // An insert can commit despite a lost response. Check before deleting.
    const saved = await db.generatedImage.findUnique({
      where: { id: imageId },
    });
    if (saved?.url !== upload.ufsUrl) {
      await utapi
        .deleteFiles(upload.key)
        .catch(() =>
          console.warn("Pixel Router upload cleanup failed", upload.key),
        );
    }
    if (saved?.userId === userId) return saved;
    throw error;
  }
}

async function persistGeneratedImage(
  imageUrl: string,
  prompt: string,
  userId: string,
  filePrefix: string,
) {
  const imageResponse = await fetch(imageUrl);
  if (!imageResponse.ok) {
    throw new Error("Failed to download generated image");
  }

  const imageBlob = await imageResponse.blob();
  const imageBuffer = await imageBlob.arrayBuffer();
  return persistImageBytes(
    new Uint8Array(imageBuffer),
    prompt,
    userId,
    filePrefix,
  );
}

async function generateFalImage(
  prompt: string,
  model: ImageModelList,
  userId: string,
  aspectRatio: ImageAspectRatio,
) {
  const falConfig = requireOptionalIntegration({
    integration: "FAL",
    envVar: "FAL_API_KEY",
    value: env.FAL_API_KEY,
    feature: "AI image generation",
  });

  if (!falConfig.ok) {
    const openRouterKey = env.OPENROUTER_API_KEY?.trim();
    if (!openRouterKey) {
      return {
        success: false,
        error: falConfig.error,
      };
    }

    const generated = await generateOpenRouterImage({
      apiKey: openRouterKey,
      prompt,
      model,
      aspectRatio,
    });
    const image = await persistImageBytes(
      generated.bytes,
      prompt,
      userId,
      "image",
      generated.extension,
      generated.mimeType,
    );
    return {
      success: true,
      image,
    };
  }

  fal.config({
    credentials: falConfig.value,
  });

  const result = await fal.subscribe(model, {
    input: getFalImageGenerationInput({ model, prompt, aspectRatio }),
  });

  const imageUrl = result.data?.images?.[0]?.url;
  if (!imageUrl) {
    throw new Error("Failed to generate image");
  }

  const image = await persistGeneratedImage(imageUrl, prompt, userId, "image");

  return {
    success: true,
    image,
  };
}

// Pin the configured model before the first billable request. The browser
// keeps this signed ticket through a lost response or a change of defaults.
function signature(
  user: string,
  prompt: string,
  ratio: string,
  payload: string,
) {
  const secret = env.NEXTAUTH_SECRET || env.PIXELROUTER_API_KEY;
  if (!secret) throw Error("Missing Pixel Router configuration");
  return createHmac("sha256", secret)
    .update(JSON.stringify(["pixelrouter", user, prompt, ratio, payload]))
    .digest();
}

export async function preparePixelRouterImage(
  prompt: string,
  ratio: ImageAspectRatio,
) {
  const session = await auth();
  if (!session?.user?.isAdmin || !session.user.id)
    throw Error("Admin access required");
  const model = env.PIXELROUTER_IMAGE_MODEL?.trim() || "bytedance/seedream-5-5";
  const payload = randomUUID() + ":" + model;
  return (
    signature(session.user.id, prompt, ratio, payload).toString("hex") +
    ":" +
    payload
  );
}

export async function generateImageAction(
  prompt: string,
  model: ImageModelList | "pixelrouter/auto" = DEFAULT_IMAGE_MODEL,
  aspectRatio: ImageAspectRatio = "16:9",
  pixelRouterRequestId?: string,
) {
  const session = await auth();

  if (!session?.user?.id) {
    return {
      success: false,
      error: "You must be logged in to generate images",
    };
  }

  try {
    const actualModel = session.user.isAdmin ? model : DEFAULT_IMAGE_MODEL;
    if (actualModel === "pixelrouter/auto") {
      const ticket = pixelRouterRequestId ?? "";
      const payload = ticket.slice(65);
      if (
        !/^[a-f0-9]{64}:[a-f0-9-]{36}:.+$/.test(ticket) ||
        !timingSafeEqual(
          signature(session.user.id, prompt, aspectRatio, payload),
          Buffer.from(ticket.slice(0, 64), "hex"),
        )
      ) {
        return {
          success: false,
          invalidTicket: true,
          error:
            "Invalid recovery ticket. Check Pixel Router activity before retrying.",
        };
      }
      const originalModel = payload.slice(37);
      // Bind recovery to the authenticated admin. Don't accept user-provided job IDs.
      const imageId =
        "pr_" +
        createHash("sha256")
          .update(JSON.stringify([session.user.id, pixelRouterRequestId]))
          .digest("hex");
      const saved = await db.generatedImage.findUnique({
        where: { id: imageId },
      });
      if (saved?.userId === session.user.id)
        return { success: true, image: saved };
      const generated = await generatePixelRouterImage(
        env.PIXELROUTER_API_KEY?.trim() ?? "",
        prompt,
        aspectRatio,
        originalModel,
        imageId,
        env.PIXELROUTER_MEDIA_HOSTS ?? "",
      );
      const image = await persistImageBytes(
        generated.bytes,
        prompt,
        session.user.id,
        "image",
        generated.extension,
        generated.mimeType,
        imageId,
      ).catch(() => {
        throw new Error(
          "Saving Pixel Router job " +
            generated.jobId +
            " failed. Retry in this tab with the same prompt.",
        );
      });
      return { success: true, image };
    }
    return await generateFalImage(
      prompt,
      actualModel,
      session.user.id,
      aspectRatio,
    );
  } catch (error) {
    if (error instanceof PixelRouterRejection) {
      return { success: false, error: error.message, rejected: true };
    }
    console.error("Error generating image:", error);
    return {
      success: false,
      error:
        error instanceof Error ? error.message : "Failed to generate image",
    };
  }
}
