/**
 * 批次重送重試用盡（DEAD）的 webhook 事件：上游恢復後使用（docs/operations.md#outbox_dead）。
 *
 * 預設只列出，不修改；加 --yes 才把它們改回 PENDING，由 outbox dispatcher 重新投遞（依事件 id 順序）。
 * 上游必須以事件 id（evt_…）做冪等，重送不會造成重複處理。
 *
 *   npm run ops:redeliver-dead -- --tenant <租戶 ID>
 *   npm run ops:redeliver-dead -- --tenant <租戶 ID> --since 2026-12-04T09:00:00+08:00 --yes
 *
 * 參數：--tenant 租戶 ID、--since ISO 時間（事件建立時間）、--type 事件類型、--limit 上限（預設 1000）、--yes 執行
 */
import { parseArgs } from 'node:util';
import { closeDb, db } from '../src/infra/db/pool.js';
import { audit } from '../src/infra/db/repositories.js';

const { values } = parseArgs({
  options: {
    tenant: { type: 'string' },
    since: { type: 'string' },
    type: { type: 'string' },
    limit: { type: 'string', default: '1000' },
    yes: { type: 'boolean', default: false },
  },
});

const since = values.since ? new Date(values.since) : null;
if (since && Number.isNaN(since.getTime())) {
  console.error('--since 不是合法的時間');
  process.exit(2);
}

try {
  const where = `status = 'DEAD'
    AND ($1::uuid IS NULL OR tenant_id = $1)
    AND ($2::timestamptz IS NULL OR created_at >= $2)
    AND ($3::text IS NULL OR event_type = $3)`;
  const params = [values.tenant ?? null, since, values.type ?? null];
  const r = await db().query<{ id: string; tenant_id: string; event_type: string; last_error: string | null; created_at: Date }>(
    `SELECT id, tenant_id, event_type, last_error, created_at FROM outbox_events WHERE ${where} ORDER BY id LIMIT $4`,
    [...params, Number(values.limit)],
  );
  console.log(`符合條件的 DEAD 事件：${r.rows.length} 筆`);
  for (const e of r.rows) console.log(`  evt_${e.id}  ${e.event_type}  ${e.tenant_id}  ${e.last_error ?? ''}`);
  if (!values.yes) {
    console.log('\n這是預覽，沒有任何修改。確認上游已恢復後加 --yes 執行。');
  } else if (r.rows.length) {
    const ids = r.rows.map((e) => e.id);
    await db().query(
      `UPDATE outbox_events SET status = 'PENDING', attempt_count = 0, next_retry_at = now(), last_error = NULL
       WHERE id = ANY($1) AND status = 'DEAD'`,
      [ids],
    );
    await audit(db(), { actor: 'ops:redeliver-dead', action: 'outbox.redeliver_bulk', detail: { count: ids.length, first: ids[0], last: ids.at(-1) } });
    console.log(`\n已改回 PENDING：${ids.length} 筆，dispatcher 會重新投遞`);
  }
} finally {
  await closeDb();
}
