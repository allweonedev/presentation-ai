const api = "https://pixelrouter.ai/v1";
const seedreamHost = "ark-acg-ap-southeast-1.tos-ap-southeast-1.volces.com";

export class PixelRouterRejection extends Error {}
export class PixelRouterJobFailed extends Error {}
export class PixelRouterDeliveryError extends Error {
  constructor(
    id: string,
    readonly expired: boolean,
  ) {
    super(
      "Pixel Router job " +
        id +
        " completed, but " +
        (expired
          ? "its download link expired. Retrying cannot renew it."
          : "the image is unavailable. Retry the download for this job."),
    );
  }
}

async function downloadImage(url: string, hosts: string) {
  const target = new URL(url);
  const allowed = [
    seedreamHost,
    ...hosts.split(",").map((host) => host.trim().toLowerCase()),
  ];
  if (
    target.protocol !== "https:" ||
    target.username ||
    target.password ||
    target.port ||
    !allowed.includes(target.hostname)
  ) {
    throw new Error("Unapproved media host");
  }
  const result = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(60000),
  });
  if (result.status === 410) {
    void result.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!result.ok || !result.body) throw Error("Download failed");
  const reader = result.body.getReader();
  let size = 0;
  const chunks: Buffer[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 16 * 1024 * 1024) {
      await reader.cancel();
      throw Error("Image exceeds 16 MiB");
    }
    chunks.push(Buffer.from(value));
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a")
    return { bytes, extension: "png", mimeType: "image/png" };
  if (bytes.subarray(0, 3).toString("hex") === "ffd8ff")
    return { bytes, extension: "jpg", mimeType: "image/jpeg" };
  if (
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  )
    return { bytes, extension: "webp", mimeType: "image/webp" };
  throw Error("Invalid image");
}

export async function generatePixelRouterImage(
  apiKey: string,
  prompt: string,
  aspectRatio: string,
  model = "bytedance/seedream-5-5",
  request: string = crypto.randomUUID(),
  hosts = "",
) {
  if (!apiKey.startsWith("pr_live_"))
    throw Error("Set a live PIXELROUTER_API_KEY");
  const headers = { Authorization: "Bearer " + apiKey };
  const limit = 0.1;
  const body = {
    type: "image",
    model,
    prompt,
    aspect_ratio: aspectRatio,
    max_cost: limit,
  };
  const deadline = Date.now() + 900000;
  let id: string | undefined;
  try {
    let response = await fetch(api + "/generations", {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        "Idempotency-Key": request,
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(60000),
    });
    for (;;) {
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        const reason: Record<number, string> = {
          400: "Check the prompt and model settings",
          401: "Check the server key",
          402: "Check the account balance and spending cap",
          403: "Access denied",
          413: "Input too large",
          422: "Unsupported request or price above the cap",
        };
        if (!id && reason[response.status]) {
          throw new PixelRouterRejection(
            "Pixel Router rejected this request (HTTP " +
              response.status +
              "). " +
              reason[response.status],
          );
        }
        throw new Error();
      }
      const job = await response.json();
      if (!id && /^live_[a-f0-9-]{36}$/.test(job.id)) id = job.id;
      if (!id || job.id !== id || job.sandbox !== false) throw Error();
      if (job.status === "completed") {
        if (
          job.type !== "image" ||
          !job.model ||
          (model !== "auto" && job.model !== model) ||
          typeof job.cost_usd !== "number" ||
          job.cost_usd < 0 ||
          job.cost_usd > limit
        )
          throw Error();
        if (
          typeof job.output !== "string" ||
          !job.output.startsWith("https://")
        ) {
          throw new PixelRouterDeliveryError(
            id,
            job.error === "This temporary media link expired.",
          );
        }
        let image;
        try {
          image = await downloadImage(job.output, hosts);
        } catch {
          throw new PixelRouterDeliveryError(id, false);
        }
        if (!image) throw new PixelRouterDeliveryError(id, true);
        return { ...image, jobId: id };
      }
      if (job.status === "failed")
        throw new PixelRouterJobFailed("Pixel Router job " + id + " failed.");
      if (!["pending", "unknown"].includes(job.status)) throw Error();
      const ms =
        Math.max(
          1,
          Number(
            response.headers.get("Retry-After") || job.retry_after_seconds || 5,
          ),
        ) * 1000;
      if (!Number.isFinite(ms) || Date.now() + ms >= deadline) throw Error();
      await new Promise((resolve) => setTimeout(resolve, ms));
      const left = deadline - Date.now();
      if (left <= 0) throw Error();
      response = await fetch(api + "/generations/" + id, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(Math.min(left, 60000)),
      });
    }
  } catch (error) {
    if (
      error instanceof PixelRouterRejection ||
      error instanceof PixelRouterJobFailed ||
      error instanceof PixelRouterDeliveryError
    )
      throw error;
    const reference = id
      ? "job " + id
      : "submission with idempotency key " + request;
    throw new Error(
      "Check Pixel Router " +
        reference +
        ". Retry in this tab with the same prompt to recover it.",
    );
  }
}
