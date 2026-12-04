import { config, type Config } from '../config.js';
import { redis } from '../infra/redis.js';
import { alert } from '../lib/alert.js';
import { logger } from '../lib/logger.js';
import { getSnapshot, type Snapshot } from '../metrics/snapshot.js';

/**
 * 內建告警檢查（排程 health-check，預設每 5 分鐘）：
 * 依門檻比對業務快照，超標就透過 alert() 寫告警 log＋推播 ALERT_WEBHOOK_URL。
 * 不架 Prometheus 也能收到；有架的話，ops/prometheus/alerts.yml 是同一套門檻。
 * 同一種告警在冷卻時間（ALERT_COOLDOWN_MINUTES）內只發一次。
 * 每一種告警的處理步驟見 docs/operations.md。
 */
export interface Finding {
  /** 告警代碼，也是 docs/operations.md 的章節錨點 */
  kind:
    | 'submit_failure_ratio'
    | 'outbox_backlog'
    | 'outbox_dead'
    | 'callback_backlog'
    | 'callback_latency'
    | 'callback_rejected'
    | 'queue_backlog'
    | 'stuck_created';
  message: string;
  detail: Record<string, unknown>;
}

type Thresholds = Pick<
  Config,
  | 'ALERT_SUBMIT_FAILURE_RATIO'
  | 'ALERT_SUBMIT_MIN_SAMPLES'
  | 'ALERT_OUTBOX_DUE_COUNT'
  | 'ALERT_OUTBOX_DUE_SECONDS'
  | 'ALERT_CALLBACK_BACKLOG_SECONDS'
  | 'ALERT_CALLBACK_P95_SECONDS'
  | 'ALERT_CALLBACK_REJECTED_PER_HOUR'
  | 'ALERT_QUEUE_WAITING'
  | 'ALERT_STUCK_CREATED'
>;

const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

/** 純函式：快照 × 門檻 → 告警清單（方便測試） */
export function evaluate(s: Snapshot, t: Thresholds): Finding[] {
  const out: Finding[] = [];
  const samples = s.submittedLastHour + s.failedLastHour;
  if (samples >= t.ALERT_SUBMIT_MIN_SAMPLES && s.submitFailureRatio >= t.ALERT_SUBMIT_FAILURE_RATIO)
    out.push({
      kind: 'submit_failure_ratio',
      message: `最近 1 小時建單失敗率 ${round(s.submitFailureRatio * 100)}%（${s.failedLastHour}/${samples}）`,
      detail: { failed: s.failedLastHour, submitted: s.submittedLastHour },
    });
  if (s.outboxDue >= t.ALERT_OUTBOX_DUE_COUNT || s.outboxOldestDueSeconds >= t.ALERT_OUTBOX_DUE_SECONDS)
    out.push({
      kind: 'outbox_backlog',
      message: `Webhook 堆積 ${s.outboxDue} 筆，最舊已等 ${Math.round(s.outboxOldestDueSeconds)} 秒`,
      detail: { due: s.outboxDue, oldest_seconds: Math.round(s.outboxOldestDueSeconds) },
    });
  if (s.outboxDead > 0)
    out.push({
      kind: 'outbox_dead',
      message: `${s.outboxDead} 筆 webhook 重試用盡（DEAD），上游沒收到`,
      detail: { dead: s.outboxDead },
    });
  if (s.callbacksOldestUnprocessedSeconds >= t.ALERT_CALLBACK_BACKLOG_SECONDS)
    out.push({
      kind: 'callback_backlog',
      message: `${s.callbacksUnprocessed} 筆物流商回調未處理，最舊已等 ${Math.round(s.callbacksOldestUnprocessedSeconds)} 秒`,
      detail: { unprocessed: s.callbacksUnprocessed, oldest_seconds: Math.round(s.callbacksOldestUnprocessedSeconds) },
    });
  if (s.callbackLatencyP95Seconds >= t.ALERT_CALLBACK_P95_SECONDS)
    out.push({
      kind: 'callback_latency',
      message: `回調處理延遲 p95 ${round(s.callbackLatencyP95Seconds)} 秒`,
      detail: { p95_seconds: round(s.callbackLatencyP95Seconds) },
    });
  if (s.callbacksRejectedLastHour >= t.ALERT_CALLBACK_REJECTED_PER_HOUR)
    out.push({
      kind: 'callback_rejected',
      message: `最近 1 小時 ${s.callbacksRejectedLastHour} 筆回調驗簽失敗或格式錯誤`,
      detail: { rejected: s.callbacksRejectedLastHour },
    });
  const waiting = Object.entries(s.queueJobs)
    .map(([q, st]) => ({ queue: q, waiting: (st.waiting ?? 0) + (st.delayed ?? 0) }))
    .filter((x) => x.waiting >= t.ALERT_QUEUE_WAITING);
  if (waiting.length)
    out.push({
      kind: 'queue_backlog',
      message: `佇列積壓：${waiting.map((w) => `${w.queue} ${w.waiting}`).join('、')}`,
      detail: { queues: waiting },
    });
  if (s.stuckCreated >= t.ALERT_STUCK_CREATED)
    out.push({
      kind: 'stuck_created',
      message: `${s.stuckCreated} 筆託運單卡在 CREATED 超過 10 分鐘`,
      detail: { stuck: s.stuckCreated },
    });
  return out;
}

/** 排程進入點：發出冷卻期外的告警，回傳實際發出的代碼 */
export async function runHealthCheck(): Promise<{ findings: Finding['kind'][]; sent: Finding['kind'][] }> {
  const c = config();
  const findings = evaluate(await getSnapshot(0), c);
  const sent: Finding['kind'][] = [];
  for (const f of findings) {
    // SET NX EX：多個 Worker 同時檢查也只發一次；冷卻期內不重複
    const fresh = await redis().set(`alert-cooldown:${f.kind}`, '1', 'EX', c.ALERT_COOLDOWN_MINUTES * 60, 'NX');
    if (!fresh) continue;
    await alert(f.kind, f.message, { ...f.detail, runbook: `docs/operations.md#${f.kind}` });
    sent.push(f.kind);
  }
  if (findings.length) logger.info({ findings: findings.map((f) => f.kind), sent }, 'health check done');
  return { findings: findings.map((f) => f.kind), sent };
}
