import { Gauge } from 'prom-client';
import { SHIPMENT_STATUSES } from '../domain/shipment/types.js';
import { businessRegistry } from './registry.js';
import { getSnapshot, type Snapshot } from './snapshot.js';

/**
 * 業務指標：每次被抓取時從快照（getSnapshot，15 秒快取）填值。
 * 對應規格 M4「監控告警（失敗率、回調延遲、outbox 堆積）」，另加佇列積壓與卡單。
 */
let registered = false;

function gauge(name: string, help: string, set: (g: Gauge, s: Snapshot) => void, labelNames: string[] = []) {
  new Gauge({
    name,
    help,
    labelNames,
    registers: [businessRegistry],
    async collect() {
      set(this, await getSnapshot());
    },
  });
}

export function registerBusinessMetrics(): void {
  if (registered) return;
  registered = true;

  gauge(
    'logistics_shipments',
    '各狀態的託運單數',
    (g, s) => {
      for (const st of SHIPMENT_STATUSES) g.set({ status: st }, s.shipmentsByStatus[st] ?? 0);
    },
    ['status'],
  );
  gauge('logistics_shipments_submitted_last_hour', '最近 1 小時成功送到物流商的託運單數', (g, s) => g.set(s.submittedLastHour));
  gauge('logistics_shipments_failed_last_hour', '最近 1 小時建單失敗（FAILED）的託運單數', (g, s) => g.set(s.failedLastHour));
  gauge('logistics_shipment_submit_failure_ratio', '最近 1 小時建單失敗率 = failed / (submitted + failed)', (g, s) =>
    g.set(s.submitFailureRatio),
  );
  gauge('logistics_shipments_stuck_created', '卡在 CREATED 超過 10 分鐘的託運單數', (g, s) => g.set(s.stuckCreated));

  gauge('logistics_outbox_due', '已到投遞時間但還沒送出的 webhook 事件數（堆積）', (g, s) => g.set(s.outboxDue));
  gauge('logistics_outbox_oldest_due_seconds', '堆積中最舊的 webhook 事件已等待秒數', (g, s) => g.set(s.outboxOldestDueSeconds));
  gauge('logistics_outbox_pending', '所有 PENDING 的 webhook 事件數（含排程重試中）', (g, s) => g.set(s.outboxPendingTotal));
  gauge('logistics_outbox_dead', '重試用盡（DEAD）的 webhook 事件數', (g, s) => g.set(s.outboxDead));

  gauge('logistics_callbacks_unprocessed', '驗簽通過但還沒處理的物流商回調數', (g, s) => g.set(s.callbacksUnprocessed));
  gauge('logistics_callbacks_oldest_unprocessed_seconds', '還沒處理的回調中最舊的已等待秒數', (g, s) =>
    g.set(s.callbacksOldestUnprocessedSeconds),
  );
  gauge('logistics_callback_latency_p95_seconds', '最近 15 分鐘回調從收到到處理完成的 p95 延遲（秒）', (g, s) =>
    g.set(s.callbackLatencyP95Seconds),
  );
  gauge('logistics_callbacks_rejected_last_hour', '最近 1 小時驗簽失敗或格式錯誤的回調數', (g, s) =>
    g.set(s.callbacksRejectedLastHour),
  );

  gauge(
    'logistics_queue_jobs',
    'BullMQ 佇列各狀態的任務數',
    (g, s) => {
      for (const [q, states] of Object.entries(s.queueJobs))
        for (const [state, n] of Object.entries(states)) g.set({ queue: q, state }, n);
    },
    ['queue', 'state'],
  );
}
