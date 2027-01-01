import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

process.env.SKIP_ENV_VALIDATION = "1";
process.env.OPENAI_API_KEY = "openai-fixture";
delete process.env.OPENROUTER_API_KEY;
delete process.env.XINDU_API_KEY;
const { assertModelIsConfigured, ensureModelIsReady, modelPicker } =
  await import("../src/lib/modelPicker");

function catalog(t: TestContext, replies: Record<string, unknown>) {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const { pathname } = new URL(input);
    calls.push(pathname);
    if (!(pathname in replies)) {
      return new Response(null, { status: 404 });
    }
    return Response.json(replies[pathname]);
  });
  return calls;
}

test("generation accepts the loaded instance ID offered by LM Studio", async (t) => {
  const calls = catalog(t, {
    "/api/v1/models": {
      models: [{ key: "weights", loaded_instances: [{ id: "my-draft" }] }],
    },
    "/v1/models": { data: [{ id: "weights" }] },
  });
  await ensureModelIsReady("lmstudio", "my-draft");
  assert.deepEqual(calls, ["/api/v1/models"]);
});

test("LM Studio still accepts an OpenAI model on older servers", async (t) => {
  catalog(t, { "/v1/models": { data: [{ id: "old-model" }] } });
  await ensureModelIsReady("lmstudio", "old-model");
});

test("legacy LM Studio modelKey values still work", async (t) => {
  catalog(t, { "/api/v0/models": { data: [{ modelKey: "legacy" }] } });
  await ensureModelIsReady("lmstudio", "legacy");
});

test("an LM Studio error cannot advertise a stale model", async (t) => {
  catalog(t, {
    "/v1/models": { error: { message: "failed" }, data: [{ id: "old" }] },
  });
  await assert.rejects(ensureModelIsReady("lmstudio", "old"));
});

test("a failed Ollama listing never starts a model pull", async (t) => {
  const calls = catalog(t, { "/api/tags": { error: "unavailable" } });
  await assert.rejects(ensureModelIsReady("ollama", "draft"));
  assert.deepEqual(calls, ["/api/tags"]);
});

test("an Ollama error takes precedence over stale installed models", async (t) => {
  const calls = catalog(t, {
    "/api/tags": { error: "retry", models: [{ name: "draft" }] },
  });
  await assert.rejects(ensureModelIsReady("ollama", "draft"));
  assert.deepEqual(calls, ["/api/tags"]);
});

test("a null error keeps the installed Ollama model available", async (t) => {
  const calls = catalog(t, {
    "/api/tags": { error: null, models: [{ name: "draft" }] },
  });
  await ensureModelIsReady("ollama", "draft");
  assert.deepEqual(calls, ["/api/tags"]);
});

test("direct OpenRouter clients cannot inherit an OpenAI key", () => {
  assert.throws(
    () => modelPicker("openrouter", "openai/gpt-4.1"),
    /OPENROUTER_API_KEY/,
  );
});

test("a valid empty listing still allows an Ollama download", async (t) => {
  const calls: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string, init: RequestInit) => {
      const { pathname } = new URL(input);
      calls.push(pathname);
      if (pathname === "/api/pull") {
        assert.equal(init.method, "POST");
        assert.deepEqual(JSON.parse(String(init.body)), {
          name: "draft",
          stream: true,
        });
        return Response.json({ status: "success" });
      }
      return Response.json({
        models: calls.length === 1 ? [] : [{ name: "draft" }],
      });
    },
  );
  await ensureModelIsReady("ollama", "draft");
  assert.deepEqual(calls, ["/api/tags", "/api/pull", "/api/tags"]);
});

test("Xindu never borrows the default provider's key", () => {
  assert.throws(
    () => assertModelIsConfigured("xindu", "gpt-6.3-astra"),
    /XINDU_API_KEY/,
  );
  assert.throws(() => modelPicker("xindu", "gpt-6.3-astra"), /XINDU_API_KEY/);
});
