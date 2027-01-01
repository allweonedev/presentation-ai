import assert from "node:assert/strict";
import { test } from "node:test";

process.env.SKIP_ENV_VALIDATION = "1";
process.env.XINDU_API_KEY = " xindu-fixture ";
process.env.OPENAI_API_KEY = "openai-fixture";
process.env.OPENROUTER_API_KEY = "router-fixture";
const { assertModelIsConfigured, modelPicker } = await import(
  "../src/lib/modelPicker"
);

const cases = [
  ["xindu", "gpt-6.3-astra", "https://xindu.xyz/v1/responses", "xindu-fixture"],
  [
    "xindu",
    "claude-opus-5-6",
    "https://xindu.xyz/v1/chat/completions",
    "xindu-fixture",
  ],
  [
    "xindu",
    "gemini-4-argon",
    "https://xindu.xyz/v1/chat/completions",
    "xindu-fixture",
  ],
  [
    "openai",
    "gpt-4o-mini",
    "https://api.openai.com/v1/chat/completions",
    "openai-fixture",
  ],
  [
    "openrouter",
    "openai/gpt-4.1",
    "https://openrouter.ai/api/v1/chat/completions",
    "router-fixture",
  ],
] as const;

for (const [provider, id, url, key] of cases) {
  test(`${provider} sends ${id} to its own endpoint with its own key`, async (t) => {
    const requests: Request[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push(request);
        return Response.json(
          request.url.endsWith("/responses")
            ? {
                id: "resp_test",
                object: "response",
                model: id,
                status: "completed",
                output: [
                  {
                    type: "message",
                    role: "assistant",
                    content: [
                      { type: "output_text", text: "draft", annotations: [] },
                    ],
                  },
                ],
              }
            : {
                id: "chatcmpl-test",
                model: id,
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content: "draft" },
                    finish_reason: "stop",
                  },
                ],
              },
        );
      },
    );
    assertModelIsConfigured(provider, id);
    const client = modelPicker(provider, id);
    assert.equal(requests.length, 0);
    const result = await client.invoke("outline");
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.ok(request);
    assert.equal(request.url, url);
    assert.equal(request.method, "POST");
    assert.equal(request.headers.get("authorization"), `Bearer ${key}`);
    assert.equal((await request.json()).model, id);
    assert.equal(result.text, "draft");
  });
}
