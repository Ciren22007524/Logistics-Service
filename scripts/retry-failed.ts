/**
 * 批次重送建單失敗（FAILED）的託運單：物流商故障排除後使用（docs/operations.md#submit_failure_ratio）。
 *
 * 預設只列出會處理的單，不做任何修改；加 --yes 才真的重送。
 *
 *   npm run ops:retry-failed -- --carrier ECPAY_CVS --since 2026-12-04T09:00:00+08:00
 *   npm run ops:retry-failed -- --carrier ECPAY_CVS --hours 3 --error RETRYABLE --yes
 *
 * 參數：--carrier 物流商代碼、--since ISO 時間、--hours 最近幾小時（與 --since 擇一）、
 *       --error last_error 含有的字（例如 RETRYABLE、AUTH）、--tenant 租戶 ID、--limit 上限（預設 500）、--yes 執行
 */
import { parseArgs } from 'node:util';
import { retryShipment } from '../src/domain/shipment/shipment.service.js';
import { closeDb, db } from '../src/infra/db/pool.js';
import { closeQueues } from '../src/infra/queue/queues.js';
import { closeRedis } from '../src/infra/redis.js';

const { values } = parseArgs({
  options: {
    carrier: { type: 'string' },
    since: { type: 'string' },
    hours: { type: 'string' },
    error: { type: 'string' },
    tenant: { type: 'string' },
    limit: { type: 'string', default: '500' },
    yes: { type: 'boolean', default: false },
  },
});

const since = values.since
  ? new Date(values.since)
  : values.hours
    ? new Date(Date.now() - Number(values.hours) * 3600_000)
    : null;
if (!since || Number.isNaN(since.getTime())) {
  console.error('需要 --since <ISO 時間> 或 --hours <小時數>，避免一次重送全部歷史失敗單');
  process.exit(2);
}

try {
  const r = await db().query<{ id: string; external_ref: string; carrier_code: string; last_error: string | null; updated_at: Date }>(
    `SELECT id, external_ref, carrier_code, last_error, updated_at FROM shipments
     WHERE status = 'FAILED' AND updated_at >= $1
       AND ($2::text IS NULL OR carrier_code = $2)
       AND ($3::text IS NULL OR last_error ILIKE '%' || $3 || '%')
       AND ($4::uuid IS NULL OR tenant_id = $4)
     ORDER BY updated_at LIMIT $5`,
    [since, values.carrier?.toUpperCase() ?? null, values.error ?? null, values.tenant ?? null, Number(values.limit)],
  );
  console.log(`符合條件的 FAILED 託運單：${r.rows.length} 筆（自 ${since.toISOString()}）`);
  for (const s of r.rows) console.log(`  ${s.id}  ${s.carrier_code}  ${s.external_ref}  ${s.last_error ?? ''}`);
  if (!values.yes) {
    console.log('\n這是預覽，沒有任何修改。確認後加 --yes 執行。');
  } else {
    let ok = 0;
    for (const s of r.rows) {
      try {
        await retryShipment(s.id, { id: 'ops:retry-failed' });
        ok++;
      } catch (err) {
        console.error(`  重送失敗 ${s.id}：${(err as Error).message}`);
      }
    }
    console.log(`\n已重新排入 ${ok}/${r.rows.length} 筆，Worker 會依序送出`);
  }
} finally {
  await closeQueues();
  await closeRedis();
  await closeDb();
}
