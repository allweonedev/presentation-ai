// Run with Node 24: node --test tests/web-search.test.mjs
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { afterEach, test } from "node:test";
import { pathToFileURL, fileURLToPath } from "node:url";

/** @type {{ TAVILY_API_KEY?: string, KEENABLE_API_KEY?: string, WEB_SEARCH_PROVIDER?: string }} */
const env = {};
/** @type {Array<{ apiKey: string, query: string }>} */
const tavilyCalls = [];

const registry = /** @type {any} */ (globalThis);
registry.__searchTestEnv = env;
registry.__searchTestTavilyCalls = tavilyCalls;

const src = new URL("../src/", import.meta.url);
const data = (/** @type {string} */ code) =>
  "data:text/javascript," + encodeURIComponent(code);

/** @type {Record<string, string>} */
const stubs = {
  "@/env": data("export const env = globalThis.__searchTestEnv;"),
  zod: data(
    "const z = { object: () => ({}), string: () => ({}) }; export default z;",
  ),
  "@langchain/core/tools": data(
    "export const tool = (execute) => ({ invoke: execute });",
  ),
  "@tavily/core": data(
    "export const tavily = ({ apiKey }) => ({ search: async (query) => { globalThis.__searchTestTavilyCalls.push({ apiKey, query }); return { query, results: [{ title: 'Tavily result', url: 'https://example.com/t', content: 'Tavily text' }] }; } });",
  ),
};

const hooks = /** @type {any} */ (nodeModule);
hooks.registerHooks({
  /** @param {string} specifier @param {any} context @param {any} nextResolve */
  resolve(specifier, context, nextResolve) {
    if (stubs[specifier]) {
      return { url: stubs[specifier], shortCircuit: true };
    }
    let url;
    if (specifier.startsWith("@/")) {
      url = new URL(specifier.slice(2) + ".ts", src).href;
    } else if (
      specifier.startsWith("./") &&
      context.parentURL?.startsWith(src.href) &&
      !specifier.endsWith(".ts")
    ) {
      url = new URL(specifier + ".ts", context.parentURL).href;
    }
    if (url) return { url, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { search_tool } = await import(
  pathToFileURL(fileURLToPath(new URL("ai/tools/search.ts", src))).href
);
const originalFetch = globalThis.fetch;
/** @type {Array<{ url: string, headers: Headers, body: any }>} */
let calls = [];

/** @param {unknown} payload @param {number} [status] */
function respond(payload, status = 200) {
  globalThis.fetch = async (input, init) => {
    calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "{}")),
    });
    return new Response(JSON.stringify(payload), { status });
  };
}

afterEach(() => {
  delete env.TAVILY_API_KEY;
  delete env.KEENABLE_API_KEY;
  delete env.WEB_SEARCH_PROVIDER;
  tavilyCalls.length = 0;
  calls = [];
  globalThis.fetch = originalFetch;
});

test("Keenable is used when its key is set and returns every title and URL", async () => {
  env.KEENABLE_API_KEY = "keenable-test";
  env.TAVILY_API_KEY = "tavily-test";
  respond({
    results: [
      {
        title: "First",
        url: "https://example.com/1",
        snippet: "One",
        description: "ignored",
      },
      { title: "Second", url: "https://example.com/2", snippet: "Two" },
      { title: "Third", url: "https://example.com/3", description: "ignored" },
    ],
  });
  assert.deepEqual(JSON.parse(await search_tool.invoke({ query: "topic" })), {
    query: "topic",
    results: [
      { title: "First", url: "https://example.com/1", content: "One" },
      { title: "Second", url: "https://example.com/2", content: "Two" },
      { title: "Third", url: "https://example.com/3", content: "" },
    ],
  });
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.url, "https://api.keenable.ai/v1/search");
  assert.equal(call.headers.get("X-API-Key"), "keenable-test");
  assert.deepEqual(call.body, {
    query: "topic",
    max_results: 5,
    mode: "realtime",
    snippet_max_length: 2000,
    disable_cards: true,
  });
  assert.deepEqual(tavilyCalls, []);
});

test("Tavily remains available for existing users and when explicitly selected", async () => {
  env.TAVILY_API_KEY = "tavily-test";
  respond({});
  const first = JSON.parse(await search_tool.invoke({ query: "topic" }));
  assert.equal(first.results[0].title, "Tavily result");
  env.KEENABLE_API_KEY = "keenable-test";
  env.WEB_SEARCH_PROVIDER = "tavily";
  await search_tool.invoke({ query: "another topic" });
  assert.deepEqual(tavilyCalls, [
    { apiKey: "tavily-test", query: "topic" },
    { apiKey: "tavily-test", query: "another topic" },
  ]);
  assert.deepEqual(calls, []);
});

test("explicit Keenable does not fall back to sending a Tavily key", async () => {
  env.TAVILY_API_KEY = "tavily-test";
  env.WEB_SEARCH_PROVIDER = "keenable";
  respond({});
  assert.match(
    await search_tool.invoke({ query: "topic" }),
    /KEENABLE_API_KEY/,
  );
  assert.deepEqual(calls, []);
});

test("Keenable HTTP errors and invalid responses return the search error", async () => {
  env.KEENABLE_API_KEY = "keenable-test";
  const originalError = console.error;
  console.error = () => {};
  try {
    respond({ error: "limited" }, 429);
    assert.equal(
      await search_tool.invoke({ query: "topic" }),
      "Search failed",
    );
    respond({});
    assert.equal(
      await search_tool.invoke({ query: "topic" }),
      "Search failed",
    );
  } finally {
    console.error = originalError;
  }
});

test("Keenable times out after 30 seconds and returns the search error", async () => {
  env.KEENABLE_API_KEY = "keenable-test";
  const originalTimeout = AbortSignal.timeout;
  const originalError = console.error;
  const controller = new AbortController();
  /** @type {number[]} */
  const deadlines = [];
  AbortSignal.timeout = (ms) => {
    deadlines.push(ms);
    return controller.signal;
  };
  console.error = () => {};
  /** @type {AbortSignal | null | undefined} */
  let capturedSignal;
  globalThis.fetch = async (_input, init) => {
    capturedSignal = init?.signal;
    controller.abort(new DOMException("Timed out", "TimeoutError"));
    throw controller.signal.reason;
  };
  try {
    assert.equal(
      await search_tool.invoke({ query: "topic" }),
      "Search failed",
    );
    assert.equal(capturedSignal, controller.signal);
    assert.deepEqual(deadlines, [30_000]);
  } finally {
    AbortSignal.timeout = originalTimeout;
    console.error = originalError;
  }
});
