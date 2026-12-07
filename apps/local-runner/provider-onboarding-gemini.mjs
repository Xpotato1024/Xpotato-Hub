const MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1";
const CHECK_TIMEOUT_MS = 5_000;

async function checkModels(apiKey, fetchImpl, signal) {
  const response = await fetchImpl(MODELS_URL, {
    method: "GET",
    headers: { "x-goog-api-key": apiKey },
    redirect: "error",
    signal,
  });

  if (response.status === 401 || response.status === 403) {
    return { state: "auth-rejected" };
  }
  if (response.status === 400) {
    const body = await response.json();
    const details = body?.error?.details;
    if (Array.isArray(details) && details.some((detail) =>
      detail?.["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" &&
      detail.reason === "API_KEY_INVALID"
    )) {
      return { state: "auth-rejected" };
    }
  }
  if (!response.ok) return { state: "unavailable" };

  const body = await response.json();
  const name = Array.isArray(body?.models) ? body.models[0]?.name : undefined;
  if (typeof name !== "string" || !/^models\/[^/\s]+$/.test(name)) {
    return { state: "unavailable" };
  }
  return { state: "connected" };
}

// The owner-local runner supplies its configured GEMINI_API_KEY explicitly.
export async function checkProvider({ apiKey, fetchImpl = globalThis.fetch } = {}) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) return { state: "setup-required" };

  const controller = new AbortController();
  let timer;
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ state: "unavailable" }), CHECK_TIMEOUT_MS);
    });
    return await Promise.race([checkModels(key, fetchImpl, controller.signal), timeout]);
  } catch {
    return { state: "unavailable" };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
