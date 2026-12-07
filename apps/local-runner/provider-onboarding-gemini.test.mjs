import assert from "node:assert/strict";
import test from "node:test";

import { checkProvider } from "./provider-onboarding-gemini.mjs";

const apiKey = "gemini-test-key";

test("missing or blank keys require setup without fetching", async () => {
  let requests = 0;
  const fetchImpl = () => { requests += 1; };
  assert.deepEqual(await checkProvider(), { state: "setup-required" });
  for (const missingKey of [undefined, "", " \t\n"]) {
    assert.deepEqual(await checkProvider({ apiKey: missingKey, fetchImpl }), {
      state: "setup-required",
    });
  }
  assert.equal(requests, 0);
});

test("a model resource confirms the fixed read-only request", async () => {
  const requests = [];
  const result = await checkProvider({
    apiKey: ` ${apiKey}\n`,
    fetchImpl: async (url, options) => {
      requests.push({ url, ...options });
      return Response.json({ models: [{ name: "models/gemini-fixture" }], nextPageToken: "unused" });
    },
  });

  assert.deepEqual(result, { state: "connected" });
  assert.equal(requests.length, 1);
  const [{ signal, ...request }] = requests;
  assert.deepEqual(request, {
    url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1",
    method: "GET",
    headers: { "x-goog-api-key": apiKey },
    redirect: "error",
  });
  assert.ok(signal instanceof AbortSignal);
});

test("maps HTTP responses to states without returning provider data", async () => {
  const invalidKey = {
    error: {
      message: apiKey,
      details: [{
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "API_KEY_INVALID",
      }],
    },
  };
  const cases = [
    [400, invalidKey, "auth-rejected"],
    [400, { error: { message: "Generic bad request" } }, "unavailable"],
    [401, invalidKey, "auth-rejected"],
    [403, invalidKey, "auth-rejected"],
    [302, invalidKey, "unavailable"],
    [429, invalidKey, "unavailable"],
    [503, invalidKey, "unavailable"],
  ];

  for (const [status, body, state] of cases) {
    const result = await checkProvider({
      apiKey,
      fetchImpl: async () => Response.json(body, { status }),
    });
    assert.deepEqual(result, { state }, `HTTP ${status} should yield ${state}`);
  }
});

test("unexpected success bodies and transport failures are unavailable", async () => {
  const cases = [
    async () => { throw new Error(apiKey); },
    async () => new Response("invalid JSON"),
    async () => new Response(null, { status: 204 }),
    async () => Response.json(null),
    async () => Response.json({ models: [] }),
    async () => Response.json({ models: [{ name: "not-a-model-resource" }] }),
    async () => Response.json({ models: { name: "models/gemini-fixture" } }),
  ];

  for (const fetchImpl of cases) {
    assert.deepEqual(await checkProvider({ apiKey, fetchImpl }), { state: "unavailable" });
  }
});

test("the deadline aborts a stalled request or response body", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  for (const stalledBody of [false, true]) {
    let signal;
    const result = checkProvider({
      apiKey,
      fetchImpl: async (_url, options) => {
        signal = options.signal;
        const stalled = new Promise(() => {});
        if (stalledBody) return { ok: true, status: 200, json: () => stalled };
        return stalled;
      },
    });
    await Promise.resolve();

    assert.equal(signal.aborted, false);
    t.mock.timers.tick(5_000);
    assert.deepEqual(await result, { state: "unavailable" });
    assert.equal(signal.aborted, true);
  }
});
