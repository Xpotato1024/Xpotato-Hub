const MODELS_URL = 'https://api.anthropic.com/v1/models?limit=1';
const REQUEST_TIMEOUT_MS = 5_000;

export async function checkProvider({ apiKey, fetchImpl = globalThis.fetch } = {}) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    return { state: 'setup-required' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetchImpl(MODELS_URL, {
      method: 'GET',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      redirect: 'error',
      signal: controller.signal,
    });

    if (!response.ok) {
      controller.abort();
      if (response.status === 401 || response.status === 403) {
        return { state: 'auth-rejected' };
      }
      return { state: 'unavailable' };
    }

    const models = await response.json();
    const firstModel = Array.isArray(models?.data) ? models.data[0] : undefined;
    if (firstModel?.type === 'model' && typeof firstModel.id === 'string' && firstModel.id.trim()) {
      return { state: 'connected' };
    }
    return { state: 'unavailable' };
  } catch {
    return { state: 'unavailable' };
  } finally {
    clearTimeout(timeout);
  }
}
