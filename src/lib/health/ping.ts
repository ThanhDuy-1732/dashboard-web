import type { CheckResult, HealthTarget } from '@/lib/health/types';

function causeDetail(cause: unknown): string | null {
  if (!(cause instanceof Error)) return null;

  const message = cause.message?.trim();
  if (message) return message;

  const { code } = cause as { code?: unknown };
  return typeof code === 'string' ? code : null;
}

export function describeFetchError(error: unknown): string {
  if (!(error instanceof Error)) return 'network error';

  const name = error.name;
  if (name === 'AbortError' || name === 'TimeoutError') return 'timeout';

  const message = error.message?.trim() || 'network error';
  const detail = causeDetail((error as { cause?: unknown }).cause);

  if (!detail || detail === message) return message;
  return `${message}: ${detail}`;
}

export async function pingTarget(
  target: HealthTarget,
  fetchImpl: typeof fetch = fetch,
): Promise<CheckResult> {
  const started = performance.now();

  try {
    const response = await fetchImpl(target.url, {
      method: target.method ?? 'GET',
      redirect: 'follow',
      cache: 'no-store',
      headers: { 'user-agent': 'EcosystemHubHealth/1.0', ...target.headers },
      signal: AbortSignal.timeout(target.timeoutMs),
    });

    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    const ok = response.status === target.expectedStatus;

    return {
      ok,
      statusCode: response.status,
      latencyMs,
      error: ok ? null : `HTTP ${response.status}`,
    };
  } catch (error) {
    const latencyMs = Math.max(0, Math.round(performance.now() - started));

    return {
      ok: false,
      statusCode: null,
      latencyMs,
      error: describeFetchError(error),
    };
  }
}
