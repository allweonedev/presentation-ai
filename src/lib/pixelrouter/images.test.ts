import { generatePixelRouterImage } from "./images";
import assert from "node:assert/strict";
import test from "node:test";
test("polls without resubmitting and downloads without credentials", async (t) => {
  const job = {
    id: "live_" + "1".repeat(36),
    sandbox: false,
    status: "pending",
    retry_after_seconds: 1,
  };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    calls++;
    if (calls === 1) {
      assert.equal(opts.method, "POST");
      assert.ok(new Headers(opts.headers).has("Idempotency-Key"));
      return Response.json(job);
    }
    if (calls === 2) {
      assert.ok(url.endsWith(job.id));
      return Response.json({
        ...job,
        status: "completed",
        cost_usd: 0.05,
        model: "test/img",
        type: "image",
        output: "https://example.org/img",
      });
    }
    assert.equal(opts.headers, undefined);
    return new Response(Buffer.from("89504e470d0a1a0a", "hex"));
  });
  const bytes = (
    await generatePixelRouterImage("pr_live_fixture", "lake", "16:9")
  ).bytes;
  assert.equal(bytes.length, 8);
  assert.equal(calls, 3);
});
test("rejects unconfigured calls", async () => {
  await assert.rejects(
    generatePixelRouterImage("", "lake", "16:9"),
    /PIXELROUTER_API_KEY/,
  );
});
