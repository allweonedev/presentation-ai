const api = "https://pixelrouter.ai/v1";
async function downloadImage(url: string) {
  const result = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(60000),
  });
  if (!result.ok || !result.body) throw Error("Download failed");
  const reader = result.body.getReader();
  let size = 0;
  const chunks: Buffer[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((size += value.length) > 16 * 1024 * 1024) {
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
  model = "auto",
) {
  if (!apiKey.startsWith("pr_live_"))
    throw Error("Set a live PIXELROUTER_API_KEY");
  const headers = { Authorization: "Bearer " + apiKey };
  const request = crypto.randomUUID();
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
      if (!response.ok) throw Error();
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
          job.cost_usd > limit ||
          !job.output?.startsWith("https://")
        )
          throw Error();
        return await downloadImage(job.output);
      }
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
  } catch {
    throw Error(
      "Check Pixel Router job " + (id ?? request) + " before retrying",
    );
  }
}
