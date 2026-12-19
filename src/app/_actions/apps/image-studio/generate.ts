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
  PixelRouterDeliveryError,
  PixelRouterJobFailed,
  PixelRouterRejection,
} from "@/lib/pixelrouter/images";
import { issueTicket, ticketModel } from "@/lib/pixelrouter/tickets";
import { auth } from "@/server/auth";
import { db } from "@/server/db";
import { fal } from "@fal-ai/client";
import { createHash } from "node:crypto";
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
    customId: imageId,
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
    const saved = await db.generatedImage.findUnique({
      where: { id: imageId },
    });
    // A missing row alone cannot rule out a delayed commit after a connection
    // failure. Delete only a confirmed duplicate or a rejected constraint.
    const rejected =
      error instanceof Error &&
      "code" in error &&
      (error.code === "P2002" || error.code === "P2003");
    if (saved ? saved.url !== upload.ufsUrl : rejected) {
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

// The upload can finish even when the action loses the database response.
// Resolve the server-issued ID before asking the supplier for the image again.
async function recoverUpload(id: string, userId: string, prompt: string) {
  try {
    const { data } = await utapi.getFileUrls(id, { keyType: "customId" });
    const file = data[0];
    if (!file) return;
    // Match the public ufsUrl used by uploadFiles, even for legacy lookup URLs.
    // Never persist a temporary signature.
    const key = new URL(file.url).pathname.split("/").pop();
    if (!key || (file.key !== id && file.key !== key))
      throw Error("Unexpected upload reference");
    const { ufsUrl } = await utapi.generateSignedURL(key);
    const url = new URL(ufsUrl);
    const image = await db.generatedImage.upsert({
      where: { id },
      create: { id, userId, prompt, url: url.origin + url.pathname },
      update: {},
    });
    if (image.userId !== userId) throw Error("Image ownership mismatch");
    return image;
  } catch {
    throw Error(
      "Could not verify the earlier upload. Retry in this tab with the same settings.",
    );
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

// A session can outlive a role change. Recheck on both ticket issuance and use.
async function isCurrentAdmin(id: string) {
  try {
    const user = await db.user.findUnique({
      where: { id },
      select: { role: true },
    });
    return user?.role === "ADMIN";
  } catch {
    throw new Error("Unable to verify admin access. Please try again.");
  }
}

function ticketScope(user: string, prompt: string, ratio: ImageAspectRatio) {
  return {
    user,
    prompt,
    ratio,
    apiKey: env.PIXELROUTER_API_KEY?.trim() ?? "",
    secret: env.NEXTAUTH_SECRET,
  };
}

export async function preparePixelRouterImage(
  prompt: string,
  ratio: ImageAspectRatio,
) {
  const session = await auth();
  if (
    !session?.user?.isAdmin ||
    !session.user.id ||
    !(await isCurrentAdmin(session.user.id))
  )
    throw Error("Admin access required");
  const model = env.PIXELROUTER_IMAGE_MODEL?.trim() || "bytedance/seedream-5-5";
  return issueTicket(ticketScope(session.user.id, prompt, ratio), model);
}

export async function generateImageAction(
  prompt: string,
  model: ImageModelList | "pixelrouter/auto" = DEFAULT_IMAGE_MODEL,
  aspectRatio: ImageAspectRatio = "16:9",
  pixelRouterRequestId?: string,
  recovering = false,
) {
  const session = await auth();

  if (!session?.user?.id) {
    return {
      success: false,
      error: "You must be logged in to generate images",
    };
  }

  try {
    if (model === "pixelrouter/auto") {
      if (!session.user.isAdmin || !(await isCurrentAdmin(session.user.id)))
        return { success: false, error: "Admin access required" };
      const scope = ticketScope(session.user.id, prompt, aspectRatio);
      const originalModel = ticketModel(scope, pixelRouterRequestId ?? "");
      if (!originalModel) {
        return {
          success: false,
          restartRequired: true,
          error: "This request can no longer be verified.",
        };
      }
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
      if (recovering) {
        const image = await recoverUpload(imageId, session.user.id, prompt);
        if (image) return { success: true, image };
      }
      const generated = await generatePixelRouterImage(
        scope.apiKey,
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
      session.user.isAdmin ? model : DEFAULT_IMAGE_MODEL,
      session.user.id,
      aspectRatio,
    );
  } catch (error) {
    if (error instanceof PixelRouterDeliveryError && !error.expired) {
      return { success: false, error: error.message, deliveryFailed: true };
    }
    if (
      error instanceof PixelRouterJobFailed ||
      error instanceof PixelRouterDeliveryError
    ) {
      return { success: false, error: error.message, restartRequired: true };
    }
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
