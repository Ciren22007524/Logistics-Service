import { Gauge, Registry } from 'prom-client';
import { config } from '../config.js';
import { safeEqual } from '../infra/crypto/secrets.js';
import { logger } from '../lib/logger.js';
import { registerBusinessMetrics } from './business.js';
import { businessRegistry, processRegistry } from './registry.js';

/**
 * /metrics 的共用邏輯（API 的 Fastify 路由與獨立 Worker 的小 HTTP 伺服器都用這裡）。
 *
 * 存取控制：設了 METRICS_TOKEN 就必須帶 `Authorization: Bearer <token>`；
 * 沒設時 production 一律拒絕（指標雖不含個資，但會透露業務量），其他環境允許。
 */
export type MetricsAccess = 'ok' | 'unauthorized' | 'disabled';

export function checkMetricsAccess(authorization: string | undefined): MetricsAccess {
  const token = config().METRICS_TOKEN;
  if (!token) return config().isProduction ? 'disabled' : 'ok';
  const m = authorization?.match(/^Bearer\s+(.+)$/);
  return m && safeEqual(m[1]!, token) ? 'ok' : 'unauthorized';
}

/** 業務指標抓不到（資料庫或 Redis 掛了）時為 0；行程指標照常輸出 */
const businessUp = new Gauge({
  name: 'logistics_business_metrics_up',
  help: '業務指標（資料庫／Redis 現算）是否抓取成功：1 成功、0 失敗',
  registers: [],
});
const upRegistry = new Registry();
upRegistry.registerMetric(businessUp);

export async function renderMetrics(includeBusiness: boolean): Promise<{ contentType: string; body: string }> {
  const parts = [await processRegistry.metrics()];
  if (includeBusiness) {
    registerBusinessMetrics();
    try {
      parts.push(await businessRegistry.metrics());
      businessUp.set(1);
    } catch (err) {
      logger.warn({ err }, 'business metrics collection failed');
      businessUp.set(0);
    }
    parts.push(await upRegistry.metrics());
  }
  return { contentType: processRegistry.contentType, body: parts.join('\n') };
}
