import { config } from '../config.js';
import { hmacSha256 } from '../infra/crypto/secrets.js';

/** 上游驗簽：X-Signature = hex(HMAC-SHA256(raw body, webhook_secret)) */
export function signWebhook(secret: string, body: string): string {
  return hmacSha256(secret, body);
}

export async function deliverWebhook(
  url: string, secret: string, envelope: { id: string; type: string }, fetchImpl: typeof fetch = fetch,
) {
  const startedAt = new Date();
  const started = performance.now();
  const body = JSON.stringify(envelope);
  const timestamp = String(Math.floor(startedAt.getTime() / 1000));
  const signal = AbortSignal.timeout(config().WEBHOOK_TIMEOUT_MS);
  let error: string | null = null;
  let errorCode: 'http_error' | 'timeout' | 'network_error' | null = null;
  let httpStatus: number | null = null;
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'logistics-service-webhook/1',
        'x-event-id': envelope.id,
        'x-event-type': envelope.type,
        'x-timestamp': timestamp,
        'x-signature': signWebhook(secret, body),
      },
      body,
      redirect: 'manual',
      signal,
    });
    httpStatus = response.status;
    if (response.status < 200 || response.status >= 300) {
      error = `HTTP ${response.status}`;
      errorCode = 'http_error';
    }
    await response.body?.cancel().catch(() => undefined);
  } catch (cause) {
    const timedOut = signal.aborted || (cause instanceof Error && cause.name === 'TimeoutError');
    errorCode = timedOut ? 'timeout' : 'network_error';
    error = timedOut ? 'timeout' : cause instanceof Error && cause.message ? cause.message : 'network error';
  }

  return { startedAt, durationMs: Math.round(performance.now() - started), httpStatus, error, errorCode };
}
