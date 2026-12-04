/**
 * 監控指標與告警檢查：需要 PostgreSQL 與 Redis（TEST_DATABASE_URL / TEST_REDIS_URL），未設定時跳過。
 */
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const DB = process.env.TEST_DATABASE_URL;
const REDIS = process.env.TEST_REDIS_URL;

describe.skipIf(!DB || !REDIS)('metrics and health check', () => {
  let app: FastifyInstance;
  let m: {
    pool: typeof import('../../src/infra/db/pool.js');
    repo: typeof import('../../src/infra/db/repositories.js');
    config: typeof import('../../src/config.js');
    snapshot: typeof import('../../src/metrics/snapshot.js');
    health: typeof import('../../src/workers/health-check.js');
    redis: typeof import('../../src/infra/redis.js');
    queues: typeof import('../../src/infra/queue/queues.js');
  };
  let tenantId: string;
  let apiKey: string;
  const baseEnv = {
    APP_ENV: 'test',
    DATABASE_URL: DB,
    REDIS_URL: REDIS,
    CREDENTIALS_ENC_KEYS: randomBytes(32).toString('base64'),
    ENABLE_MOCK_CARRIER: 'true',
    RUN_WORKER: 'false',
  };

  const setEnv = (extra: Record<string, string | undefined>) =>
    m.config.setConfig(m.config.loadConfig({ ...process.env, ...baseEnv, ...extra }));

  beforeAll(async () => {
    Object.assign(process.env, baseEnv);
    m = {
      pool: await import('../../src/infra/db/pool.js'),
      repo: await import('../../src/infra/db/repositories.js'),
      config: await import('../../src/config.js'),
      snapshot: await import('../../src/metrics/snapshot.js'),
      health: await import('../../src/workers/health-check.js'),
      redis: await import('../../src/infra/redis.js'),
      queues: await import('../../src/infra/queue/queues.js'),
    };
    const pool = m.pool.db();
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await (await import('../../src/infra/db/migrate.js')).migrate(pool, resolve(import.meta.dirname, '../../migrations'));
    await m.redis.redis().flushdb();

    const tenant = await m.repo.createTenant({ name: '指標測試', webhook_url: 'https://upstream.test/hook' });
    tenantId = tenant.id;
    apiKey = (await m.repo.createApiKey(tenantId, 't')).key;
    const accountId = await m.pool.tx((c) =>
      m.repo.createCarrierAccount(
        {
          tenant_id: tenantId,
          carrier_code: 'MOCK',
          name: 'mock',
          credentials: { callbackSecret: 's' },
          is_sandbox: true,
          is_default: true,
          sender_info: { name: '寄件人', phone: '0911222333' },
        },
        c,
      ),
    );

    // 資料：3 筆 FAILED、1 筆成功送出、1 筆卡在 CREATED 20 分鐘
    const ins = (status: string, ref: string, ageMin = 0) =>
      pool.query(
        `INSERT INTO shipments (tenant_id, carrier_account_id, carrier_code, service_type, external_ref, idempotency_key, status, recipient, updated_at)
         VALUES ($1, $2, 'MOCK', 'HOME_DELIVERY', $3, $3, $4, '{"name":"王小明","phone":"0912345678"}', now() - make_interval(mins => $5))`,
        [tenantId, accountId, ref, status, ageMin],
      );
    for (const i of [1, 2, 3]) await ins('FAILED', `SECRET-REF-F${i}`);
    await ins('LABEL_PENDING', 'SECRET-REF-OK');
    await ins('CREATED', 'SECRET-REF-STUCK', 20);
    const ev = (type: string, status: string, extra = '') =>
      pool.query(
        `INSERT INTO outbox_events (tenant_id, event_type, payload, status ${extra ? ', next_retry_at' : ''})
         VALUES ($1, $2, $3, 'SENT' ${extra})`,
        [tenantId, type, JSON.stringify({ data: { status } })],
      );
    for (let i = 0; i < 3; i++) await ev('shipment.failed', 'FAILED');
    await ev('shipment.status_changed', 'LABEL_PENDING');
    // webhook：2 筆到期未送（最舊 10 分鐘前到期）、1 筆排程重試中（未到期）、1 筆 DEAD
    await pool.query(
      `INSERT INTO outbox_events (tenant_id, event_type, payload, status, next_retry_at) VALUES
       ($1, 'shipment.status_changed', '{"data":{}}', 'PENDING', now() - interval '10 minutes'),
       ($1, 'shipment.status_changed', '{"data":{}}', 'PENDING', now() - interval '1 minute'),
       ($1, 'shipment.status_changed', '{"data":{}}', 'PENDING', now() + interval '1 hour'),
       ($1, 'shipment.status_changed', '{"data":{}}', 'DEAD', now())`,
      [tenantId],
    );
    // 回調：1 筆驗簽通過但 20 分鐘沒處理、2 筆已處理（延遲 3 秒與 30 秒）、1 筆驗簽失敗
    await pool.query(
      `INSERT INTO carrier_callbacks (carrier_code, body, verified, processed_at, received_at) VALUES
       ('MOCK', '{}', true, NULL, now() - interval '20 minutes'),
       ('MOCK', '{}', true, now() - interval '5 minutes', now() - interval '5 minutes 3 seconds'),
       ('MOCK', '{}', true, now() - interval '4 minutes', now() - interval '4 minutes 30 seconds'),
       ('MOCK', '{}', false, now(), now())`,
    );

    setEnv({});
    app = await (await import('../../src/api/app.js')).buildApp({ logger: false });
  });

  afterAll(async () => {
    await app?.close();
    await m?.queues.closeQueues();
    await m?.redis.closeRedis();
    await m?.pool.closeDb();
  });

  const scrape = (auth?: string) =>
    app.inject({ method: 'GET', url: '/metrics', headers: auth ? { authorization: auth } : {} });
  const value = (body: string, line: string) => {
    const found = body.split('\n').find((l) => l.startsWith(`${line} `));
    return found === undefined ? undefined : Number(found.slice(line.length + 1));
  };

  it('存取控制：開發環境免 token；設了 token 就必須帶；production 沒設 token 不開放', async () => {
    expect((await scrape()).statusCode).toBe(200);

    setEnv({ METRICS_TOKEN: 'metrics-secret' });
    expect((await scrape()).statusCode).toBe(401);
    expect((await scrape('Bearer wrong')).statusCode).toBe(401);
    expect((await scrape('Bearer metrics-secret')).statusCode).toBe(200);

    setEnv({ APP_ENV: 'production', METRICS_TOKEN: undefined, CREDENTIALS_ENC_KEYS: baseEnv.CREDENTIALS_ENC_KEYS });
    expect((await scrape()).statusCode).toBe(404);
    setEnv({});
  });

  it('業務指標反映實際資料', async () => {
    m.snapshot.clearSnapshotCache();
    const r = await scrape();
    expect(r.headers['content-type']).toContain('text/plain');
    const b = r.body;
    expect(value(b, 'logistics_business_metrics_up')).toBe(1);
    expect(value(b, 'logistics_shipments{status="FAILED"}')).toBe(3);
    expect(value(b, 'logistics_shipments{status="DELIVERED"}')).toBe(0);
    expect(value(b, 'logistics_shipments_failed_last_hour')).toBe(3);
    expect(value(b, 'logistics_shipments_submitted_last_hour')).toBe(1);
    expect(value(b, 'logistics_shipment_submit_failure_ratio')).toBe(0.75);
    expect(value(b, 'logistics_shipments_stuck_created')).toBe(1);
    expect(value(b, 'logistics_outbox_due')).toBe(2);
    expect(value(b, 'logistics_outbox_oldest_due_seconds')).toBeGreaterThanOrEqual(599);
    expect(value(b, 'logistics_outbox_pending')).toBe(3);
    expect(value(b, 'logistics_outbox_dead')).toBe(1);
    expect(value(b, 'logistics_callbacks_unprocessed')).toBe(1);
    expect(value(b, 'logistics_callbacks_oldest_unprocessed_seconds')).toBeGreaterThanOrEqual(1199);
    // 兩筆延遲 3 秒、30 秒 → p95 介於兩者之間、接近 30
    expect(value(b, 'logistics_callback_latency_p95_seconds')).toBeGreaterThan(25);
    expect(value(b, 'logistics_callbacks_rejected_last_hour')).toBe(1);
    expect(b).toContain('logistics_queue_jobs{queue="submit-shipment",state="waiting"}');
  });

  it('HTTP 指標用路由樣板；輸出不含租戶、訂單編號、個資', async () => {
    await app.inject({ method: 'GET', url: '/v1/shipments/00000000-0000-0000-0000-000000000000', headers: { authorization: `Bearer ${apiKey}` } });
    const b = (await scrape()).body;
    expect(b).toMatch(/logistics_http_requests_total\{method="GET",route="\/v1\/shipments\/:id",status="404"\} 1/);
    expect(b).not.toContain('00000000-0000-0000-0000-000000000000');
    expect(b).not.toContain(tenantId);
    expect(b).not.toContain('SECRET-REF');
    expect(b).not.toContain('王小明');
    expect(b).not.toContain('0912345678');
  });

  it('告警檢查：發出超標的告警；冷卻時間內不重複', async () => {
    const first = await m.health.runHealthCheck();
    expect(first.findings.sort()).toEqual(['callback_backlog', 'outbox_backlog', 'outbox_dead'].sort());
    expect(first.sent.sort()).toEqual(first.findings.sort());
    const second = await m.health.runHealthCheck();
    expect(second.findings.sort()).toEqual(first.findings.sort());
    expect(second.sent).toEqual([]);
  });

  it('資料庫連不上：行程指標照常輸出，business_metrics_up = 0', async () => {
    m.snapshot.clearSnapshotCache();
    const pool = m.pool.db();
    const original = pool.query.bind(pool);
    (pool as unknown as { query: unknown }).query = async () => {
      throw new Error('connection refused');
    };
    try {
      const r = await scrape();
      expect(r.statusCode).toBe(200);
      expect(value(r.body, 'logistics_business_metrics_up')).toBe(0);
      expect(r.body).toContain('logistics_http_requests_total');
    } finally {
      (pool as unknown as { query: unknown }).query = original;
      m.snapshot.clearSnapshotCache();
    }
  });
});
