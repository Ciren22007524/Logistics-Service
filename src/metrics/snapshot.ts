import { db } from '../infra/db/pool.js';
import { QUEUE, queue } from '../infra/queue/queues.js';

/**
 * 業務狀態快照：/metrics 與告警檢查（health-check）共用同一份計算。
 * 全部從 PostgreSQL／Redis 現算，API 與 Worker 分開部署時數字一致。
 * 快取 15 秒，避免 Prometheus 頻繁抓取時一直打資料庫。
 */
export interface Snapshot {
  /** 各狀態的託運單數 */
  shipmentsByStatus: Record<string, number>;
  /** 最近 1 小時：成功送到物流商（變成 LABEL_PENDING）與建單失敗（FAILED）的筆數 */
  submittedLastHour: number;
  failedLastHour: number;
  /** failed / (submitted + failed)；沒有樣本時為 0 */
  submitFailureRatio: number;
  /** 卡在 CREATED 超過 10 分鐘（應該早就送出了） */
  stuckCreated: number;
  /** outbox：已到投遞時間卻還沒送出的筆數、其中最舊的等待秒數；DEAD 總數 */
  outboxDue: number;
  outboxOldestDueSeconds: number;
  outboxPendingTotal: number;
  outboxDead: number;
  /** 回調：驗簽通過但還沒處理的筆數、最舊等了幾秒；最近 15 分鐘處理延遲 p95；最近 1 小時驗簽失敗數 */
  callbacksUnprocessed: number;
  callbacksOldestUnprocessedSeconds: number;
  callbackLatencyP95Seconds: number;
  callbacksRejectedLastHour: number;
  /** BullMQ 佇列：queue → state → 數量 */
  queueJobs: Record<string, Record<string, number>>;
  collectedAt: number;
}

const CACHE_MS = 15_000;
let cached: { at: number; value: Promise<Snapshot> } | null = null;

export function getSnapshot(maxAgeMs = CACHE_MS): Promise<Snapshot> {
  if (cached && Date.now() - cached.at < maxAgeMs) return cached.value;
  const value = collect();
  cached = { at: Date.now(), value };
  // 失敗不要留在快取裡
  value.catch(() => {
    if (cached?.value === value) cached = null;
  });
  return value;
}

/** 測試用 */
export function clearSnapshotCache(): void {
  cached = null;
}

const num = (v: unknown) => Number(v ?? 0) || 0;

async function collect(): Promise<Snapshot> {
  const pool = db();
  const [byStatus, submits, stuck, outbox, callbacks, latency] = await Promise.all([
    pool.query<{ status: string; n: string }>('SELECT status, count(*) AS n FROM shipments GROUP BY status'),
    // 送出與失敗都以 outbox 事件計：狀態轉換與 outbox 同一個 transaction，數字可靠
    pool.query<{ submitted: string; failed: string }>(
      `SELECT
         count(*) FILTER (WHERE event_type = 'shipment.status_changed' AND payload->'data'->>'status' = 'LABEL_PENDING') AS submitted,
         count(*) FILTER (WHERE event_type = 'shipment.failed') AS failed
       FROM outbox_events WHERE created_at > now() - interval '1 hour'`,
    ),
    pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM shipments WHERE status = 'CREATED' AND updated_at < now() - interval '10 minutes'`,
    ),
    pool.query<{ due: string; oldest: string | null; pending: string; dead: string }>(
      `SELECT
         count(*) FILTER (WHERE status = 'PENDING' AND next_retry_at <= now()) AS due,
         extract(epoch FROM now() - min(next_retry_at) FILTER (WHERE status = 'PENDING' AND next_retry_at <= now())) AS oldest,
         count(*) FILTER (WHERE status = 'PENDING') AS pending,
         count(*) FILTER (WHERE status = 'DEAD') AS dead
       FROM outbox_events WHERE status IN ('PENDING', 'DEAD')`,
    ),
    pool.query<{ unprocessed: string; oldest: string | null; rejected: string }>(
      `SELECT
         count(*) FILTER (WHERE verified AND processed_at IS NULL) AS unprocessed,
         extract(epoch FROM now() - min(received_at) FILTER (WHERE verified AND processed_at IS NULL)) AS oldest,
         count(*) FILTER (WHERE verified = false AND received_at > now() - interval '1 hour') AS rejected
       FROM carrier_callbacks
       WHERE kind = 'TRACKING' AND (processed_at IS NULL OR received_at > now() - interval '1 hour')`,
    ),
    pool.query<{ p95: string | null }>(
      `SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM processed_at - received_at)) AS p95
       FROM carrier_callbacks
       WHERE kind = 'TRACKING' AND verified AND processed_at IS NOT NULL AND processed_at > now() - interval '15 minutes'`,
    ),
  ]);

  const queueJobs: Record<string, Record<string, number>> = {};
  for (const name of [QUEUE.submitShipment, QUEUE.fetchLabel, QUEUE.processCallback, QUEUE.pollTracking]) {
    queueJobs[name] = await queue(name).getJobCounts('waiting', 'active', 'delayed', 'failed');
  }

  const submitted = num(submits.rows[0]?.submitted);
  const failed = num(submits.rows[0]?.failed);
  return {
    shipmentsByStatus: Object.fromEntries(byStatus.rows.map((r) => [r.status, num(r.n)])),
    submittedLastHour: submitted,
    failedLastHour: failed,
    submitFailureRatio: submitted + failed > 0 ? failed / (submitted + failed) : 0,
    stuckCreated: num(stuck.rows[0]?.n),
    outboxDue: num(outbox.rows[0]?.due),
    outboxOldestDueSeconds: num(outbox.rows[0]?.oldest),
    outboxPendingTotal: num(outbox.rows[0]?.pending),
    outboxDead: num(outbox.rows[0]?.dead),
    callbacksUnprocessed: num(callbacks.rows[0]?.unprocessed),
    callbacksOldestUnprocessedSeconds: num(callbacks.rows[0]?.oldest),
    callbackLatencyP95Seconds: num(latency.rows[0]?.p95),
    callbacksRejectedLastHour: num(callbacks.rows[0]?.rejected),
    queueJobs,
    collectedAt: Date.now(),
  };
}
