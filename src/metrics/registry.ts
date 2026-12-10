import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * 監控指標（Prometheus 格式）分兩個 registry：
 *
 * - processRegistry：這個程序自己計的數（HTTP、物流商 API、webhook 投遞、建單結果）＋ Node 執行環境指標。
 *   API 與 Worker 各自一份；Worker 分開部署時由 WORKER_METRICS_PORT 提供。
 * - businessRegistry：從 PostgreSQL／Redis 現算的業務狀態（outbox 堆積、回調延遲、失敗率、佇列積壓）。
 *   只由 API 的 /metrics 提供，所以不管開幾個 Worker，數字都只有一份、不會重複加總。
 *
 * 標籤只用有限值（狀態、物流商代碼、路由樣板），不放租戶、託運單 ID 或任何個資。
 */
export const processRegistry = new Registry();
export const businessRegistry = new Registry();

collectDefaultMetrics({ register: processRegistry, prefix: 'logistics_' });

export const httpRequests = new Counter({
  name: 'logistics_http_requests_total',
  help: 'HTTP 請求數',
  labelNames: ['method', 'route', 'status'] as const,
  registers: [processRegistry],
});

export const httpDuration = new Histogram({
  name: 'logistics_http_request_duration_seconds',
  help: 'HTTP 請求處理時間',
  labelNames: ['method', 'route'] as const,
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [processRegistry],
});

export const carrierRequests = new Counter({
  name: 'logistics_carrier_requests_total',
  help: '呼叫物流商 API 的次數；outcome = ok 或錯誤類型（retryable／validation／auth／unknown）',
  labelNames: ['carrier', 'operation', 'outcome'] as const,
  registers: [processRegistry],
});

export const carrierDuration = new Histogram({
  name: 'logistics_carrier_request_duration_seconds',
  help: '呼叫物流商 API 的耗時',
  labelNames: ['carrier', 'operation'] as const,
  buckets: [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30],
  registers: [processRegistry],
});

export const submitOutcomes = new Counter({
  name: 'logistics_shipment_submit_total',
  help: 'submit-shipment 任務結果（submitted／retry_scheduled／failed／skipped／busy）',
  labelNames: ['carrier', 'outcome'] as const,
  registers: [processRegistry],
});

export const webhookDeliveries = new Counter({
  name: 'logistics_webhook_deliveries_total',
  help: 'Webhook 投遞結果（sent／failed＝排程重試／dead＝重試用盡／skipped＝租戶未設 webhook）',
  labelNames: ['outcome'] as const,
  registers: [processRegistry],
});

export const callbacksReceived = new Counter({
  name: 'logistics_carrier_callbacks_total',
  help: '收到的物流商回調；result = accepted（驗簽通過、已排入處理）或 rejected',
  labelNames: ['carrier', 'result'] as const,
  registers: [processRegistry],
});
