import assert from "node:assert/strict";
import test from "node:test";
import {
  generatePixelRouterImage,
  PixelRouterDeliveryError,
  PixelRouterJobFailed,
  PixelRouterRejection,
} from "./images";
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
    await generatePixelRouterImage(
      "pr_live_fixture",
      "lake",
      "16:9",
      "auto",
      "token",
      "example.org",
    )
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

function brokenBody(status: number) {
  return new Response(
    new ReadableStream({
      cancel() {
        throw new Error("Connection lost after headers");
      },
    }),
    { status },
  );
}

test("distinguishes a rejected POST from an uncertain submission", async (t) => {
  const mock = t.mock.method(globalThis, "fetch", async () => brokenBody(402));
  const submit = () =>
    generatePixelRouterImage(
      "pr_live_fixture",
      "lake",
      "16:9",
      "auto",
      "retry-id",
    );
  await assert.rejects(
    submit(),
    (error) =>
      error instanceof PixelRouterRejection &&
      /HTTP 402.*balance/.test(error.message),
  );
  mock.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  await assert.rejects(submit(), /idempotency key retry-id/);
});

test("replays the same token and never fetches an unapproved host", async (t) => {
  const keys: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, opts: RequestInit) => {
      keys.push(new Headers(opts.headers).get("Idempotency-Key")!);
      return Response.json({
        id: "live_" + "1".repeat(36),
        status: "completed",
        type: "image",
        model: "test/img",
        sandbox: false,
        cost_usd: 0.02,
        output: "https://example.org.invalid/image",
      });
    },
  );
  for (let i = 0; i < 2; i++) {
    await assert.rejects(
      generatePixelRouterImage(
        "pr_live_fixture",
        "lake",
        "16:9",
        "auto",
        "same-token",
        "example.org",
      ),
      /job live_/,
    );
  }
  assert.deepEqual(keys, ["same-token", "same-token"]);
});

test("expired links cannot be renewed, but temporary delivery failures allow retry", async (t) => {
  let submissions = 0;
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    if (url === "https://example.org/image") {
      assert.equal(opts.headers, undefined);
      return submissions === 2
        ? brokenBody(410)
        : new Response(null, { status: 503 });
    }
    submissions++;
    assert.equal(new Headers(opts.headers).get("Idempotency-Key"), "recover");
    return Response.json({
      id: "live_" + "1".repeat(36),
      sandbox: false,
      type: "image",
      model: "test/img",
      cost_usd: 0.02,
      status: "completed",
      ...(submissions === 1
        ? { error: "This temporary media link expired." }
        : { output: "https://example.org/image" }),
    });
  });
  for (let attempt = 1; attempt <= 3; attempt++) {
    await assert.rejects(
      generatePixelRouterImage(
        "pr_live_fixture",
        "lake",
        "16:9",
        "auto",
        "recover",
        "example.org",
      ),
      (error) =>
        error instanceof PixelRouterDeliveryError &&
        error.expired === attempt < 3 &&
        (attempt < 3
          ? /cannot renew/.test(error.message)
          : /Retry the download/.test(error.message)),
    );
    assert.equal(submissions, attempt);
  }
});

test("a failed job keeps its ID and requires a confirmed restart", async (t) => {
  const id = "live_" + "2".repeat(36);
  const job = { id, sandbox: false, status: "failed" };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    calls++;
    if (calls === 2) {
      assert.equal(opts.method, "POST");
      return Response.json({
        ...job,
        status: "pending",
        retry_after_seconds: 1,
      });
    }
    if (calls === 3) assert.ok(url.endsWith("/" + id));
    return Response.json(job);
  });
  // Both a replayed terminal receipt and a failed poll represent an accepted job.
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(
      generatePixelRouterImage("pr_live_fixture", "lake", "16:9"),
      (error) =>
        error instanceof PixelRouterJobFailed && error.message.includes(id),
    );
  }
  assert.equal(calls, 3);
});

test("a retry checks the current host list even for the original model", async (t) => {
  const output = "https://old.example.org/image";
  const downloads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    if (url === output) {
      downloads.push(url);
      assert.equal(opts.headers, undefined);
      return new Response(Buffer.from("89504e470d0a1a0a", "hex"));
    }
    assert.equal(JSON.parse(String(opts.body)).model, "original/model");
    assert.equal(
      new Headers(opts.headers).get("Idempotency-Key"),
      "same-token",
    );
    return Response.json({
      id: "live_" + "1".repeat(36),
      status: "completed",
      type: "image",
      model: "original/model",
      sandbox: false,
      cost_usd: 0.02,
      output,
    });
  });
  const retry = (hosts: string) =>
    generatePixelRouterImage(
      "pr_live_fixture",
      "lake",
      "16:9",
      "original/model",
      "same-token",
      hosts,
    );
  await assert.rejects(
    retry("new.example.org"),
    (error: unknown) =>
      error instanceof PixelRouterDeliveryError && !error.expired,
  );
  assert.deepEqual(downloads, []);
  assert.equal(
    (await retry("new.example.org, old.example.org")).extension,
    "png",
  );
  assert.deepEqual(downloads, [output]);
});
