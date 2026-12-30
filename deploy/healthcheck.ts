export interface HealthResult {
  ok: boolean;
  reason: string;
}

/**
 * Probes a local Folio Server instance without exposing credentials or internal paths.
 * 1. If GET /readyz returns 200 -> healthy; if 5xx (e.g. 503 not ready) -> unhealthy.
 * 2. If /readyz is not implemented (404), falls back to GET /healthz (200 -> healthy, 5xx -> unhealthy).
 * 3. If neither endpoint exists, falls back to CONTRACT.md auth probe: an unauthenticated GET to
 *    /v1/spaces/_healthcheck/blocks must fail closed with non-2xx JSON (401/403/404),
 *    never 2xx and never 5xx.
 */
export async function checkHealth(
  baseUrl: string,
  timeoutMs = 3000,
): Promise<HealthResult> {
  const normalized = baseUrl.replace(/\/+$/, "");

  for (const endpoint of ["/readyz", "/healthz"] as const) {
    try {
      const res = await fetch(`${normalized}${endpoint}`, {
        method: "GET",
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status === 200) {
        await res.body?.cancel();
        return { ok: true, reason: `${endpoint} returned 200` };
      }
      if (res.status >= 500) {
        await res.body?.cancel();
        return { ok: false, reason: `${endpoint} returned ${res.status}` };
      }
      await res.body?.cancel();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `${endpoint} request failed: ${message}` };
    }
  }

  try {
    const probeRes = await fetch(`${normalized}/v1/spaces/_healthcheck/blocks`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (probeRes.status >= 200 && probeRes.status < 300) {
      return {
        ok: false,
        reason: `unauthenticated space probe unexpectedly succeeded (${probeRes.status})`,
      };
    }
    if (probeRes.status >= 500) {
      return { ok: false, reason: `space probe returned ${probeRes.status}` };
    }
    if (
      probeRes.status === 401 ||
      probeRes.status === 403 ||
      probeRes.status === 404
    ) {
      const text = await probeRes.text();
      try {
        JSON.parse(text);
        return {
          ok: true,
          reason: `contract probe rejected unauthenticated request with JSON (${probeRes.status})`,
        };
      } catch {
        return {
          ok: false,
          reason: `space probe returned non-JSON error body (${probeRes.status})`,
        };
      }
    }

    return { ok: false, reason: `unexpected probe status ${probeRes.status}` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `space probe failed: ${message}` };
  }
}

if (import.meta.main) {
  const port = process.env.FOLIO_PORT?.trim() || "8080";
  const result = await checkHealth(`http://127.0.0.1:${port}`);
  if (!result.ok) {
    console.error(`healthcheck failed: ${result.reason}`);
    process.exit(1);
  }
  process.exit(0);
}
