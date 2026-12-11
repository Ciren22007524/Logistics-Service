/**
 * 整合測試：需要真的 PostgreSQL 與 Redis。
 *   TEST_DATABASE_URL=postgresql://logistics:logistics-local-only@127.0.0.1:25432/logistics_test
 *   TEST_REDIS_URL=redis://127.0.0.1:26379/15
 * 未設定時整個檔案跳過。S3 以記憶體替身取代。
 */
import { createHmac, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { Worker } from 'bullmq';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let failLabelUpload = false;
const objects = new Map<string, { body: Uint8Array; type: string }>();
vi.mock('../../src/infra/storage/s3.js', () => ({
  ensureBucket: async () => undefined,
  putObject: async (key: string, body: Uint8Array, type: string) => {
    if (failLabelUpload) throw new Error('label storage unavailable');
    objects.set(key, { body, type });
  },
  getObject: async (key: string) => {
    const o = objects.get(key);
    if (!o) throw new Error('NoSuchKey');
    return o.body;
  },
  signedUrl: async (key: string) => `http://s3.test/${key}?X-Amz-Signature=fake`,
}));

const DB = process.env.TEST_DATABASE_URL;
const REDIS = process.env.TEST_REDIS_URL;

describe.skipIf(!DB || !REDIS)('end-to-end flow', () => {
  let app: FastifyInstance;
  let tenantId: string;
  let apiKey: string;
  let mockAccountId: string;
  let callbackSecret: string;
  let webhookSecret: string;

  // 延後載入：先設好環境變數
  let mod: {
    db: typeof import('../../src/infra/db/pool.js');
    repo: typeof import('../../src/infra/db/repositories.js');
    submit: typeof import('../../src/workers/submit-shipment.js');
    label: typeof import('../../src/workers/fetch-label.js');
    callbacks: typeof import('../../src/domain/tracking/callbacks.js');
    dispatcher: typeof import('../../src/outbox/dispatcher.js');
    mock: typeof import('../../src/carriers/mock/mock.adapter.js');
    queues: typeof import('../../src/infra/queue/queues.js');
    redis: typeof import('../../src/infra/redis.js');
    crypto: typeof import('../../src/infra/crypto/secrets.js');
    daily: typeof import('../../src/workers/daily-checks.js');
  };

  beforeAll(async () => {
    Object.assign(process.env, {
      APP_ENV: 'test',
      DATABASE_URL: DB,
      REDIS_URL: REDIS,
      CREDENTIALS_ENC_KEYS: randomBytes(32).toString('base64'),
      AUTH_DEV_BYPASS: 'true',
      ENABLE_MOCK_CARRIER: 'true',
      EXCEPTION_OVERDUE_HOURS: '6',
      PUBLIC_BASE_URL: 'http://localhost:4310',
      ADMIN_WEB_URL: 'http://localhost:5310',
      OIDC_CLIENT_ID: '',
      OIDC_CLIENT_SECRET: '',
    });
    mod = {
      db: await import('../../src/infra/db/pool.js'),
      repo: await import('../../src/infra/db/repositories.js'),
      submit: await import('../../src/workers/submit-shipment.js'),
      label: await import('../../src/workers/fetch-label.js'),
      callbacks: await import('../../src/domain/tracking/callbacks.js'),
      dispatcher: await import('../../src/outbox/dispatcher.js'),
      mock: await import('../../src/carriers/mock/mock.adapter.js'),
      queues: await import('../../src/infra/queue/queues.js'),
      redis: await import('../../src/infra/redis.js'),
      crypto: await import('../../src/infra/crypto/secrets.js'),
      daily: await import('../../src/workers/daily-checks.js'),
    };
    const pool = mod.db.db();
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const { migrate } = await import('../../src/infra/db/migrate.js');
    await migrate(pool, resolve(import.meta.dirname, '../../migrations'));
    await mod.redis.redis().flushdb();

    const tenant = await mod.repo.createTenant({
      name: 'T1',
      webhook_url: 'https://upstream.test/hook',
      store_map_return_origins: ['https://shop.test'],
    });
    tenantId = tenant.id;
    webhookSecret = tenant.webhook_secret;
    apiKey = (await mod.repo.createApiKey(tenantId, 'test')).key;
    callbackSecret = 'cb-secret';
    mockAccountId = await mod.db.tx((c) =>
      mod.repo.createCarrierAccount(
        {
          tenant_id: tenantId,
          carrier_code: 'MOCK',
          name: 'mock',
          credentials: { callbackSecret },
          is_sandbox: true,
          is_default: true,
          sender_info: { name: '寄件人', phone: '0911222333' },
        },
        c,
      ),
    );
    const { buildApp } = await import('../../src/api/app.js');
    app = await buildApp({ logger: false });
  });

  afterAll(async () => {
    await app?.close();
    await mod?.queues.closeQueues();
    await mod?.redis.closeRedis();
    await mod?.db.closeDb();
  });

  beforeEach(async () => {
    await mod.db.db().query("UPDATE outbox_events SET status = 'SENT' WHERE status = 'PENDING'");
  });

  const auth = { authorization: '' };
  const headers = (key?: string) => ({
    authorization: `Bearer ${apiKey}`,
    ...(key ? { 'idempotency-key': key } : {}),
  });
  const body = (over: Record<string, unknown> = {}) => ({
    external_ref: 'ORD-20261112-0001',
    service_type: 'HOME_DELIVERY',
    recipient: { name: '王小明', phone: '0912345678', zip: '330', address: '桃園市桃園區某某路1號' },
    package: { weight_g: 1200, length_cm: 30, width_cm: 20, height_cm: 10 },
    declared_value: 1500,
    items_summary: '服飾一批',
    preferred_time_slot: 'AFTERNOON',
    metadata: { channel: 'web' },
    ...over,
  });
  const create = (key: string, b = body()) => app.inject({ method: 'POST', url: '/v1/shipments', headers: headers(key), payload: b });

  const shipmentRow = async (id: string) => (await mod.repo.getShipment(id))!;

  const sendMockCallback = (trackingNumber: string, status_code: string, occurred_at: string, secret = callbackSecret) => {
    const { body: b, signature } = mod.mock.buildMockCallback(secret, { tracking_number: trackingNumber, status_code, occurred_at });
    return app.inject({
      method: 'POST',
      url: `/callbacks/MOCK/${mockAccountId}`,
      headers: { 'content-type': 'application/json', 'x-mock-signature': signature },
      payload: b,
    });
  };

  const processPendingCallbacks = async () => {
    const r = await mod.db.db().query<{ id: string }>(
      'SELECT id FROM carrier_callbacks WHERE verified AND processed_at IS NULL ORDER BY id',
    );
    for (const row of r.rows) await mod.callbacks.processCallback(row.id);
  };

  it('rejects missing/invalid API key and missing Idempotency-Key', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/shipments', headers: auth })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/shipments', headers: { authorization: 'Bearer lsk_wrongwrongwrongwrongwrong' } })).statusCode).toBe(401);
    const r = await app.inject({ method: 'POST', url: '/v1/shipments', headers: headers(), payload: body() });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('idempotency_key_required');
  });

  it('validates input before creating', async () => {
    const r = await create('bad-1', body({ recipient: { name: '王小明', phone: '12345678', address: '某某路' } }));
    expect(r.statusCode).toBe(422);
    expect(Object.keys(r.json().error.details)).toEqual(expect.arrayContaining(['recipient.phone', 'recipient.address']));
    const r2 = await create('bad-2', body({ recipient: { name: '', phone: '1' } }));
    expect(Object.keys(r2.json().error.details)).toEqual(expect.arrayContaining(['recipient.name', 'recipient.phone']));
    const n = await mod.db.db().query("SELECT count(*)::int AS n FROM shipments WHERE idempotency_key LIKE 'bad-%'");
    expect(n.rows[0].n).toBe(0);
  });

  it('idempotency: same key returns same shipment; different body → 409; concurrent → one row', async () => {
    const a = await create('idem-1');
    expect(a.statusCode).toBe(202);
    expect(a.json()).toMatchObject({ status: 'CREATED', external_ref: 'ORD-20261112-0001' });
    const b = await create('idem-1');
    expect(b.statusCode).toBe(200);
    expect(b.json().id).toBe(a.json().id);
    expect(b.headers['idempotent-replayed']).toBe('true');
    const c = await create('idem-1', body({ external_ref: 'OTHER' }));
    expect(c.statusCode).toBe(409);

    const results = await Promise.all(Array.from({ length: 10 }, () => create('idem-concurrent')));
    const ids = new Set(results.map((r) => r.json().id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.statusCode === 202)).toHaveLength(1);
    const n = await mod.db.db().query("SELECT count(*)::int AS n FROM shipments WHERE idempotency_key = 'idem-concurrent'");
    expect(n.rows[0].n).toBe(1);
  });

  it('full lifecycle: submit → label → callbacks (dup, out-of-order) → delivered → webhooks', async () => {
    const id = (await create('life-1')).json().id as string;

    expect(await mod.submit.submitShipment(id)).toBe('submitted');
    let s = await shipmentRow(id);
    expect(s.status).toBe('LABEL_PENDING');
    expect(s.tracking_number).toMatch(/^\d{12}$/);
    // 可重入：再跑一次不會重送
    expect(await mod.submit.submitShipment(id)).toBe('skipped');

    expect(await mod.label.fetchLabel(id)).toBe('stored');
    s = await shipmentRow(id);
    expect(s.status).toBe('READY_TO_SHIP');
    expect(objects.get(s.label_url!)?.type).toBe('application/pdf');
    expect(await mod.label.fetchLabel(id)).toBe('skipped');

    const labelRes = await app.inject({ method: 'GET', url: `/v1/shipments/${id}/label`, headers: headers() });
    expect(labelRes.statusCode).toBe(302);
    expect(labelRes.headers.location).toContain('X-Amz-Signature');

    const tn = s.tracking_number!;
    expect((await sendMockCallback(tn, 'M10', '2026-11-12T01:00:00Z')).statusCode).toBe(200);
    expect((await sendMockCallback(tn, 'M20', '2026-11-12T03:00:00Z')).statusCode).toBe(200);
    // 重複回調
    expect((await sendMockCallback(tn, 'M20', '2026-11-12T03:00:00Z')).statusCode).toBe(200);
    await processPendingCallbacks();
    expect((await shipmentRow(id)).status).toBe('IN_TRANSIT');

    // 亂序：送達先到，取件晚到
    await sendMockCallback(tn, 'M40', '2026-11-12T08:00:00Z');
    await sendMockCallback(tn, 'M30', '2026-11-12T05:00:00Z');
    await processPendingCallbacks();
    s = await shipmentRow(id);
    expect(s.status).toBe('DELIVERED');
    expect(s.delivered_at?.toISOString()).toBe('2026-11-12T08:00:00.000Z');

    const tracking = (await app.inject({ method: 'GET', url: `/v1/shipments/${id}/tracking`, headers: headers() })).json();
    expect(tracking.events.map((e: { raw_status: string }) => e.raw_status)).toEqual(['M10', 'M20', 'M30', 'M40']);
    expect(tracking.events.find((e: { raw_status: string }) => e.raw_status === 'M30').applied).toBe(false);
    expect(tracking.events[0].occurred_at).toBe('2026-11-12T09:00:00+08:00');

    // outbox：每次狀態變更一筆 + label_ready
    const ev = await mod.db.db().query<{ event_type: string; payload: { data: { status: string; previous_status?: string } } }>(
      `SELECT event_type, payload FROM outbox_events WHERE payload->'data'->>'shipment_id' = $1 ORDER BY id`,
      [id],
    );
    expect(ev.rows.map((r) => `${r.event_type}:${r.payload.data.status}`)).toEqual([
      'shipment.status_changed:LABEL_PENDING',
      'shipment.status_changed:READY_TO_SHIP',
      'shipment.label_ready:READY_TO_SHIP',
      'shipment.status_changed:PICKED_UP',
      'shipment.status_changed:IN_TRANSIT',
      'shipment.status_changed:DELIVERED',
    ]);
    expect(ev.rows.at(-1)!.payload.data.previous_status).toBe('IN_TRANSIT');

    // 投遞：上游先 500 再成功；驗證簽章
    const seen: { headers: Headers; body: string }[] = [];
    let fail = true;
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      seen.push({ headers: new Headers(init.headers), body: String(init.body) });
      return new Response('', { status: fail ? 500 : 200 });
    }) as unknown as typeof fetch;
    const first = await mod.dispatcher.dispatchBatch(50, fakeFetch);
    expect(first.failed).toBe(6);
    const retry = await mod.db.db().query(
      "SELECT attempt_count, next_retry_at > now() + interval '50 seconds' AS later FROM outbox_events WHERE status = 'PENDING'",
    );
    expect(retry.rows.every((r) => r.attempt_count === 1 && r.later)).toBe(true);
    await mod.db.db().query("UPDATE outbox_events SET next_retry_at = now() WHERE status = 'PENDING'");
    fail = false;
    expect((await mod.dispatcher.dispatchBatch(50, fakeFetch)).sent).toBe(6);
    const last = seen.at(-1)!;
    expect(last.headers.get('x-signature')).toBe(mod.crypto.hmacSha256(webhookSecret, last.body));
    expect(JSON.parse(last.body)).toMatchObject({ type: 'shipment.status_changed', data: { status: 'DELIVERED', metadata: { channel: 'web' } } });
    expect(JSON.parse(last.body).id).toMatch(/^evt_\d+$/);
  });

  it('rejects callbacks with bad signature and records them', async () => {
    const id = (await create('sig-1')).json().id as string;
    await mod.submit.submitShipment(id);
    const s = await shipmentRow(id);
    const r = await sendMockCallback(s.tracking_number!, 'M10', '2026-11-12T01:00:00Z', 'wrong-secret');
    expect(r.statusCode).toBe(400);
    const row = await mod.db.db().query('SELECT verified, error FROM carrier_callbacks ORDER BY id DESC LIMIT 1');
    expect(row.rows[0]).toMatchObject({ verified: false, error: 'signature verification failed' });
    const bad = await app.inject({ method: 'POST', url: `/callbacks/MOCK/${mockAccountId}`, headers: { 'content-type': 'text/plain' }, payload: 'not json' });
    expect(bad.statusCode).toBe(400);
    expect((await shipmentRow(id)).status).toBe('LABEL_PENDING');
  });

  it('carrier validation error → FAILED + shipment.failed; retry → CREATED → submitted', async () => {
    const id = (await create('fail-1', body({ recipient: { name: '驗證失敗', phone: '0912345678', address: '台北市中正區1號' } }))).json().id;
    expect(await mod.submit.submitShipment(id)).toBe('failed');
    const s = await shipmentRow(id);
    expect(s.status).toBe('FAILED');
    expect(s.last_error).toContain('[VALIDATION]');
    const failed = await mod.db.db().query(
      `SELECT 1 FROM outbox_events WHERE event_type = 'shipment.failed' AND payload->'data'->>'shipment_id' = $1`,
      [id],
    );
    expect(failed.rowCount).toBe(1);

    const r = await app.inject({ method: 'POST', url: `/v1/shipments/${id}/retry`, headers: headers('retry-1') });
    expect(r.statusCode).toBe(200);
    expect(r.json().status).toBe('CREATED');
  });

  it('retryable error schedules another attempt', async () => {
    const id = (await create('rt-1', body({ recipient: { name: '王小明', phone: '0912345678', address: '台北市中正區1號 #retry' } }))).json().id;
    expect(await mod.submit.submitShipment(id)).toBe('retry_scheduled');
    let s = await shipmentRow(id);
    expect(s.status).toBe('CREATED');
    expect(s.last_error).toContain('[RETRYABLE]');
    expect(await mod.submit.submitShipment(id)).toBe('submitted');
    s = await shipmentRow(id);
    expect(s.attempt_count).toBe(2);
  });

  it('cancel before pickup; not after', async () => {
    const id = (await create('cancel-1')).json().id;
    await mod.submit.submitShipment(id);
    const r = await app.inject({ method: 'POST', url: `/v1/shipments/${id}/cancel`, headers: headers('c1') });
    expect(r.json().status).toBe('CANCELLED');
    const again = await app.inject({ method: 'POST', url: `/v1/shipments/${id}/cancel`, headers: headers('c2') });
    expect(again.json().status).toBe('CANCELLED');

    const id2 = (await create('cancel-2')).json().id;
    await mod.submit.submitShipment(id2);
    await sendMockCallback((await shipmentRow(id2)).tracking_number!, 'M10', '2026-11-12T01:00:00Z');
    await processPendingCallbacks();
    const no = await app.inject({ method: 'POST', url: `/v1/shipments/${id2}/cancel`, headers: headers('c3') });
    expect(no.statusCode).toBe(409);
  });

  it('lists with cursor pagination and filters', async () => {
    const p1 = (await app.inject({ method: 'GET', url: '/v1/shipments?limit=2', headers: headers() })).json();
    expect(p1.data).toHaveLength(2);
    expect(p1.next_cursor).toBeTruthy();
    const p2 = (await app.inject({ method: 'GET', url: `/v1/shipments?limit=2&cursor=${p1.next_cursor}`, headers: headers() })).json();
    expect(p2.data[0].id).not.toBe(p1.data[1].id);
    const delivered = (await app.inject({ method: 'GET', url: '/v1/shipments?status=DELIVERED', headers: headers() })).json();
    expect(delivered.data.every((d: { status: string }) => d.status === 'DELIVERED')).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/v1/shipments?status=NOPE', headers: headers() })).statusCode).toBe(422);
  });

  it('CVS store map flow (mock): token → map → selection → redirect back; then create CVS shipment', async () => {
    const bad = await app.inject({
      method: 'GET',
      url: '/v1/cvs/store-map?carrier=MOCK&sub_type=MOCK711&return_url=https://evil.test/x',
      headers: headers(),
    });
    expect(bad.statusCode).toBe(422);
    const r = await app.inject({
      method: 'GET',
      url: `/v1/cvs/store-map?carrier=MOCK&sub_type=MOCK711&return_url=${encodeURIComponent('https://shop.test/checkout?step=2')}`,
      headers: headers(),
    });
    expect(r.statusCode).toBe(200);
    const token = new URL(r.json().url).pathname.split('/').pop()!;
    const page = await app.inject({ method: 'GET', url: `/cvs/store-map/${token}` });
    expect(page.statusCode).toBe(302);
    expect(page.headers.location).toContain('/mock-carrier/store-map');
    const sel = await app.inject({
      method: 'POST',
      url: '/cvs/store-selection/MOCK',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: `state=${token}&store_id=991182`,
    });
    expect(sel.statusCode).toBe(303);
    const back = new URL(sel.headers.location as string);
    expect(back.origin).toBe('https://shop.test');
    expect(back.searchParams.get('step')).toBe('2');
    expect(back.searchParams.get('store_id')).toBe('991182');
    // token 一次性
    const replay = await app.inject({
      method: 'POST',
      url: '/cvs/store-selection/MOCK',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: `state=${token}&store_id=991182`,
    });
    expect(replay.statusCode).toBe(400);

    const cvs = await create(
      'cvs-1',
      body({
        service_type: 'CVS_PICKUP',
        recipient: { name: '王小明', phone: '0912345678' },
        cvs_store: { sub_type: 'MOCK711', store_id: '991182', carrier_code: 'MOCK' },
        cod_amount: 990,
      }),
    );
    expect(cvs.statusCode).toBe(202);
    const id = cvs.json().id;
    await mod.submit.submitShipment(id);
    await mod.label.fetchLabel(id);
    const tn = (await shipmentRow(id)).tracking_number!;
    await sendMockCallback(tn, 'M31', '2026-11-01T01:00:00Z');
    await processPendingCallbacks();
    expect((await shipmentRow(id)).status).toBe('ARRIVED_AT_STORE');
    // 到店多日未取 → 提醒上游（只發一次）
    expect(await mod.daily.cvsExpiryCheck()).toBe(1);
    expect(await mod.daily.cvsExpiryCheck()).toBe(0);
  });

  it('batch label merge', async () => {
    const ids = (await mod.db.db().query("SELECT id FROM shipments WHERE label_url IS NOT NULL")).rows.map((r) => r.id);
    const r = await app.inject({ method: 'POST', url: '/v1/labels/batch', headers: headers('batch-1'), payload: { shipment_ids: ids } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('application/pdf');
    expect(r.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
  });

  it('webhook gives up after schedule exhausted → DEAD', async () => {
    await mod.db.db().query("UPDATE outbox_events SET status='SENT'");
    const { rows } = await mod.db.db().query<{ id: string }>(
      "INSERT INTO outbox_events (tenant_id, event_type, payload, attempt_count) VALUES ($1, 'shipment.status_changed', '{\"data\":{}}', 6) RETURNING id",
      [tenantId],
    );
    const stats = await mod.dispatcher.dispatchBatch(10, (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch);
    expect(stats.dead).toBe(1);
    const r = await mod.db.db().query('SELECT status, last_error, last_attempt_at FROM outbox_events WHERE id = $1', [rows[0]!.id]);
    expect(r.rows[0]).toMatchObject({ status: 'DEAD', last_error: 'ECONNREFUSED', last_attempt_at: expect.any(Date) });
  });

  it('lists actionable exceptions and removes them after an admin queues a retry', async () => {
    const url = '/admin/api/exceptions';
    expect((await app.inject({ url })).statusCode).toBe(401);
    const login = await app.inject({ url: '/auth/login' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await app.inject({ url: '/auth/me', headers: { cookie } });
    const admin = { cookie, 'x-csrf-token': me.json().csrf_token };

    const id = (await create('exception-failed', body({
      external_ref: 'EXCEPTION-ORDER',
      recipient: { name: '驗證失敗', phone: '0912345678', address: '台北市中正區1號' },
    }))).json().id;
    expect(await mod.submit.submitShipment(id)).toBe('failed');
    const { rows: [event] } = await mod.db.db().query<{ id: string }>(
      `INSERT INTO outbox_events (tenant_id, event_type, payload, status, attempt_count, last_error)
       VALUES ($1, 'shipment.failed', $2, 'DEAD', 7, 'HTTP 503') RETURNING id`,
      [tenantId, JSON.stringify({ data: { shipment_id: id, external_ref: 'EXCEPTION-ORDER' } })],
    );

    const list = await app.inject({ url, headers: admin });
    expect(list.statusCode).toBe(200);
    expect(list.json().data).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'shipment', id, tenant_name: 'T1', attempt_count: 1, last_attempt_at: expect.any(String) }),
      expect.objectContaining({ kind: 'webhook', id: event!.id, shipment_id: id, last_error: 'HTTP 503', last_attempt_at: null }),
    ]));
    const filtered = await app.inject({ url: url + '?kind=webhook&limit=1', headers: admin });
    expect(filtered.json()).toMatchObject({ data: [{ kind: 'webhook', id: event!.id }], has_more: true });

    const redeliver = `/admin/api/outbox/${event!.id}/redeliver?only_dead=true`;
    expect((await app.inject({ method: 'POST', url: redeliver, headers: { cookie } })).statusCode).toBe(403);
    const redeliveries = await Promise.all([
      app.inject({ method: 'POST', url: redeliver, headers: admin }),
      app.inject({ method: 'POST', url: redeliver, headers: admin }),
    ]);
    expect(redeliveries.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    const activity = `/admin/api/exceptions/shipment/${id}/activity`;
    expect((await app.inject({ method: 'POST', url: activity, headers: admin, payload: { action: 'claim' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/admin/api/shipments/${id}/retry`, headers: admin })).statusCode).toBe(200);
    const mine = await app.inject({ url: url + '?assignment=mine', headers: admin });
    expect(mine.json().data).toEqual([expect.objectContaining({ id, case_state: 'pending', is_mine: true })]);
    expect((await app.inject({ url: activity, headers: admin })).json().data[0].action).toBe('retry');

    const refreshed = await app.inject({ url, headers: admin });
    expect(refreshed.json().data.find((item: { shipment_id: string }) => item.shipment_id === id)).toBeUndefined();
  });

  it('admin API requires session and CSRF; dev bypass login works', async () => {
    expect((await app.inject({ method: 'GET', url: '/admin/api/dashboard' })).statusCode).toBe(401);
    const login = await app.inject({ method: 'GET', url: '/auth/login?return_to=/shipments' });
    expect(login.statusCode).toBe(302);
    expect(login.headers.location).toBe('http://localhost:5310/shipments');
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie } });
    const csrf = me.json().csrf_token;
    expect(csrf).toBeTruthy();
    const dash = await app.inject({ method: 'GET', url: '/admin/api/dashboard', headers: { cookie } });
    expect(dash.statusCode).toBe(200);
    expect(dash.json().shipments_by_status.DELIVERED).toBeGreaterThan(0);

    const noCsrf = await app.inject({ method: 'POST', url: '/admin/api/tenants', headers: { cookie }, payload: { name: 'x' } });
    expect(noCsrf.statusCode).toBe(403);
    const badOrigin = await app.inject({
      method: 'POST',
      url: '/admin/api/tenants',
      headers: { cookie, 'x-csrf-token': csrf, origin: 'https://evil.test' },
      payload: { name: 'x' },
    });
    expect(badOrigin.statusCode).toBe(403);
    const ok = await app.inject({
      method: 'POST',
      url: '/admin/api/tenants',
      headers: { cookie, 'x-csrf-token': csrf, origin: 'http://localhost:5310' },
      payload: { name: 'T2', store_map_return_origins: ['https://a.test/path'] },
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().store_map_return_origins).toEqual(['https://a.test']);
    expect(ok.json().webhook_secret).toMatch(/^whsec_/);

    // 後台模擬回調走完整流程
    const id = (await create('admin-sim')).json().id;
    await mod.submit.submitShipment(id);
    const sim = await app.inject({
      method: 'POST',
      url: `/admin/api/shipments/${id}/simulate`,
      headers: { cookie, 'x-csrf-token': csrf },
      payload: { status_code: 'M10' },
    });
    expect(sim.json().ack.status).toBe(200);
    await processPendingCallbacks();
    expect((await shipmentRow(id)).status).toBe('PICKED_UP');

    const detail = await app.inject({ method: 'GET', url: `/admin/api/shipments/${id}`, headers: { cookie } });
    expect(detail.json().tracking_events).toHaveLength(1);
    expect(detail.json().audit_logs[0].action).toBe('shipment.create');

    const logout = await app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie }, payload: {} });
    expect(logout.json().ok).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie } })).statusCode).toBe(401);
  });

  it('non-production refuses production carrier accounts', async () => {
    const prodId = await mod.db.tx((c) =>
      mod.repo.createCarrierAccount(
        {
          tenant_id: tenantId,
          carrier_code: 'MOCK',
          name: 'prod',
          credentials: { callbackSecret: 'x' },
          is_sandbox: false,
          is_default: false,
          sender_info: { name: 'a', phone: '0911222333' },
        },
        c,
      ),
    );
    const r = await create('prod-1', body({ carrier_account_id: prodId }));
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe('production_account_forbidden');
  });

  it('shows a label failure after the final attempt and clears it when the label becomes downloadable', async () => {
    const id = (await create('label-exception')).json().id;
    expect(await mod.submit.submitShipment(id)).toBe('submitted');
    const login = await app.inject({ url: '/auth/login' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await app.inject({ url: '/auth/me', headers: { cookie } });
    const admin = { cookie, 'x-csrf-token': me.json().csrf_token };
    const list = async () => (await app.inject({ url: '/admin/api/exceptions?kind=label', headers: admin })).json().data;
    failLabelUpload = true;
    try {
      await expect(mod.label.runFetchLabel(id, false, 1, 5)).rejects.toThrow('label storage unavailable');
      expect(await list()).toEqual([]);
      await expect(mod.label.runFetchLabel(id, false, 5, 5)).rejects.toThrow('label storage unavailable');
      expect(await list()).toEqual([expect.objectContaining({ id, attempt_count: 5, last_error: 'label storage unavailable' })]);
    } finally {
      failLabelUpload = false;
    }
    const retry = await app.inject({ method: 'POST', url: `/admin/api/shipments/${id}/refetch-label`, headers: admin });
    expect(retry.statusCode).toBe(200);
    const queue = mod.queues.queue<{ shipmentId: string }>(mod.queues.QUEUE.fetchLabel);
    const job = (await queue.getWaiting()).find((candidate) => candidate.name === 'label-force' && candidate.data.shipmentId === id);
    expect(job).toBeDefined();
    expect(await mod.label.runFetchLabel(job!.data.shipmentId, true, 1, job!.opts.attempts!)).toBe('stored');
    expect(await list()).toEqual([]);
    expect((await app.inject({ url: `/admin/api/shipments/${id}/label`, headers: admin })).statusCode).toBe(302);
  });

  it('requeues a failed verified callback and applies the tracking event once', async () => {
    const queue = mod.queues.queue<{ callbackId: string }>(mod.queues.QUEUE.processCallback);
    await queue.drain(true);
    const tracking = 'MOCK-LATE-REFERENCE';
    const occurredAt = new Date().toISOString();
    expect((await sendMockCallback(tracking, 'M10', occurredAt)).statusCode).toBe(200);
    expect((await sendMockCallback(tracking, 'M10', occurredAt, 'bad-signature')).statusCode).not.toBe(200);
    const worker = new Worker<{ callbackId: string }>(queue.name, null, {
      connection: mod.redis.newRedisConnection(), autorun: false,
    });
    try {
      const job = (await worker.getNextJob('callback-test', { block: false }))!;
      const id = job.data.callbackId;
      const login = await app.inject({ url: '/auth/login' });
      const cookie = String(login.headers['set-cookie']).split(';')[0]!;
      const me = await app.inject({ url: '/auth/me', headers: { cookie } });
      const admin = { cookie, 'x-csrf-token': me.json().csrf_token };
      const list = async () => (await app.inject({ url: '/admin/api/exceptions?kind=callback', headers: admin })).json().data;
      await expect(mod.callbacks.runCallback(id, 1, 8)).rejects.toThrow('shipment not found');
      expect(await list()).not.toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
      const failure = await mod.callbacks.runCallback(id, 8, 8).catch((error: Error) => error);
      job.discard();
      await job.moveToFailed(failure as Error, 'callback-test', false);
      const exceptions = await list();
      expect(exceptions).toEqual(expect.arrayContaining([expect.objectContaining({ id, attempt_count: 8, can_retry: true })]));
      const invalid = exceptions.find((item: { last_error: string }) => item.last_error === 'signature verification failed');
      expect(invalid.can_retry).toBe(false);
      expect((await app.inject({ method: 'POST', url: `/admin/api/callbacks/${invalid.id}/retry`, headers: admin })).statusCode).toBe(409);

      const shipmentId = (await create('late-callback')).json().id;
      await mod.submit.submitShipment(shipmentId);
      await mod.db.db().query('UPDATE shipments SET tracking_number = $2 WHERE id = $1', [shipmentId, tracking]);
      const retry = await app.inject({ method: 'POST', url: `/admin/api/callbacks/${id}/retry`, headers: admin });
      expect(retry.statusCode).toBe(200);
      const replay = (await worker.getNextJob('callback-replay', { block: false }))!;
      expect(replay.data.callbackId).toBe(id);
      expect(replay.attemptsMade).toBe(0);
      expect(await mod.callbacks.runCallback(id, 1, 8)).toBe('processed');
      await replay.moveToCompleted('processed', 'callback-replay', false);
      expect(await mod.callbacks.processCallback(id)).toBe('skipped');
      expect(await mod.repo.listTrackingEvents(shipmentId)).toHaveLength(1);
      expect(await list()).not.toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
    } finally {
      await worker.close();
    }
  });

  it('claims a stale shipment once across concurrent scans', async () => {
    const id = (await create('stale-exception')).json().id;
    await mod.db.db().query("UPDATE shipments SET updated_at = now() - interval '2 hours' WHERE id = $1", [id]);
    const results = await Promise.all([mod.daily.staleAlert(), mod.daily.staleAlert()]);
    expect(results.map((result) => result.CREATED).sort()).toEqual([0, 1]);
    expect((await mod.daily.staleAlert()).CREATED).toBe(0);
    await mod.submit.submitShipment(id);
    const { rows } = await mod.db.db().query('SELECT stale_alerted_at FROM shipments WHERE id = $1', [id]);
    expect(rows[0].stale_alerted_at).toBeNull();
  });

  it('exports selected shipment inputs in order and reports missing values without recipient data', async () => {
    const ready = (await create('export-ready')).json().id;
    const incomplete = (await create('export-incomplete', body({ package: null, preferred_time_slot: null }))).json().id;
    const missing = '00000000-0000-4000-8000-000000000001';
    const url = '/admin/api/shipments/route-planning/export';
    const payload = { shipment_ids: [incomplete, missing, ready, ready.toUpperCase()] };
    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(401);
    const login = await app.inject({ url: '/auth/login' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await app.inject({ url: '/auth/me', headers: { cookie } });
    const admin = { cookie, 'x-csrf-token': me.json().csrf_token };
    expect((await app.inject({ method: 'POST', url, headers: { cookie }, payload })).statusCode).toBe(403);
    const result = await app.inject({ method: 'POST', url, headers: admin, payload });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({
      version: 1,
      shipments: [
        { shipment_id: incomplete, service_type: 'HOME_DELIVERY', status: 'CREATED',
          weight_g: null, preferred_time_slot: null, missing_fields: ['weight_g', 'preferred_time_slot'] },
        { shipment_id: ready, service_type: 'HOME_DELIVERY', status: 'CREATED',
          weight_g: 1200, preferred_time_slot: 'AFTERNOON', missing_fields: [] },
      ],
      missing_shipment_ids: [missing],
    });
  });

  it('retains webhook delivery history across manual redelivery of the same event', async () => {
    const { rows: [event] } = await mod.db.db().query<{ id: string }>(
      `INSERT INTO outbox_events (tenant_id, event_type, payload, attempt_count)
       VALUES ($1, 'shipment.status_changed', '{"data":{}}', 6) RETURNING id`,
      [tenantId],
    );
    const ids: string[] = [];
    const respond = (status: number): typeof fetch => async (_url, init) => {
      ids.push(new Headers(init?.headers).get('x-event-id')!);
      return new Response(null, { status });
    };
    expect((await mod.dispatcher.dispatchBatch(10, respond(503))).dead).toBe(1);
    const login = await app.inject({ url: '/auth/login' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await app.inject({ url: '/auth/me', headers: { cookie } });
    const headers = { cookie, 'x-csrf-token': me.json().csrf_token };
    const url = `/admin/api/outbox/${event!.id}`;
    expect((await app.inject({ url: url + '/deliveries' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: url + '/redeliver', headers })).statusCode).toBe(200);
    expect((await mod.dispatcher.dispatchBatch(10, respond(204))).sent).toBe(1);
    const history = await app.inject({ url: url + '/deliveries', headers });
    expect(history.json()).toEqual({
      data: [
        expect.objectContaining({ outcome: 'sent', http_status: 204, duration_ms: expect.any(Number) }),
        expect.objectContaining({ outcome: 'dead', http_status: 503, error_code: 'http_error' }),
      ],
      next_cursor: null,
    });
    expect(ids).toEqual([ `evt_${event!.id}`, `evt_${event!.id}` ]);
  });

  it('compares stale tracking without mutation and only advances through the polling worker', async () => {
    const occurredAt = new Date(Date.now() - 3 * 3600_000).toISOString();
    const id = (await create('tracking-reconciliation', body({
      metadata: { mock_poll_status: 'M10', mock_poll_occurred_at: occurredAt },
    }))).json().id;
    await mod.submit.submitShipment(id);
    await mod.label.fetchLabel(id);
    await mod.db.db().query("UPDATE shipments SET updated_at = now() - interval '4 hours' WHERE id = $1", [id]);
    const login = await app.inject({ url: '/auth/login' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await app.inject({ url: '/auth/me', headers: { cookie } });
    const headers = { cookie, 'x-csrf-token': me.json().csrf_token };
    const root = '/admin/api/tracking-reconciliation';
    expect((await app.inject({ url: root })).statusCode).toBe(401);
    expect((await app.inject({ url: root, headers })).json().data).toEqual(
      expect.arrayContaining([expect.objectContaining({ id })]),
    );
    const compare = async () => (await app.inject({ method: 'POST', url: `${root}/${id}/compare`, headers })).json();
    expect(await compare()).toMatchObject({
      current_status: 'READY_TO_SHIP', carrier_status: 'PICKED_UP', result: 'advance', can_sync: true,
    });
    expect((await shipmentRow(id)).status).toBe('READY_TO_SHIP');
    expect(await mod.repo.listTrackingEvents(id)).toHaveLength(0);
    expect((await app.inject({ method: 'POST', url: `${root}/${id}/sync`, headers })).statusCode).toBe(200);
    const queue = mod.queues.queue<{ shipmentId: string }>(mod.queues.QUEUE.pollTracking);
    expect((await queue.getWaiting()).some((job) => job.data.shipmentId === id)).toBe(true);
    const { pollShipment } = await import('../../src/workers/poll-tracking.js');
    await pollShipment(id);
    expect(await compare()).toMatchObject({ result: 'match', can_sync: false });
    expect(await mod.repo.listTrackingEvents(id)).toHaveLength(1);
  });

  it('reports shipping duration and incomplete milestones by Taipei creation date', async () => {
    const completed = (await create('performance-done')).json().id;
    const pending = (await create('performance-pending')).json().id;
    const previousDay = (await create('performance-excluded')).json().id;
    await mod.submit.submitShipment(completed);
    await mod.db.db().query(
      "UPDATE shipments SET created_at = '2025-12-01 16:00:00+00' WHERE id = ANY($1::uuid[])",
      [[completed, pending]],
    );
    await mod.db.db().query("UPDATE shipments SET created_at = '2025-12-01 15:59:59+00' WHERE id = $1", [previousDay]);
    await mod.db.db().query(
      "UPDATE outbox_events SET created_at = '2025-12-01 17:00:00+00' WHERE payload->'data'->>'shipment_id' = $1",
      [completed],
    );
    await mod.db.db().query(
      "UPDATE shipments SET status = 'DELIVERED', delivered_at = '2025-12-02 00:00:00+00' WHERE id = $1",
      [completed],
    );
    await mod.db.db().query(
      `INSERT INTO tracking_events (shipment_id, status, raw_status, occurred_at, source, applied)
       VALUES ($1, 'PICKED_UP', 'early', '2025-12-01 18:00:00+00', 'CALLBACK', false),
              ($1, 'PICKED_UP', 'actual', '2025-12-01 20:00:00+00', 'CALLBACK', true)`,
      [completed],
    );

    const login = await app.inject({ url: '/auth/login' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const url = '/admin/api/reports/shipping-performance';
    const query = `?from=2025-12-02&to=2025-12-02&tenant_id=${tenantId}&carrier_code=MOCK&submit_hours=1&delivery_hours=3`;
    expect((await app.inject({ url: url + query })).statusCode).toBe(401);
    const report = await app.inject({ url: url + query, headers: { cookie } });
    expect(report.statusCode).toBe(200);
    expect(report.json().data).toEqual([expect.objectContaining({
      tenant_id: tenantId, carrier_code: 'MOCK', shipments: 2,
      submit_avg_seconds: 3600, submit_complete: 1, submit_late: 0, submit_missing: 1, submit_open_late: 1,
      delivery_avg_seconds: 14400, delivery_complete: 1, delivery_late: 1, delivery_missing: 1, delivery_open_late: 0,
    })]);
    const inverted = await app.inject({ url: url + query.replace('to=2025-12-02', 'to=2025-12-01'), headers: { cookie } });
    expect(inverted.statusCode).toBe(400);
  });

  it('keeps a claimed exception and its activity through redelivery and recovery', async () => {
    const { rows: [event] } = await mod.db.db().query<{ id: string }>(
      `INSERT INTO outbox_events (tenant_id, event_type, payload, status, last_error)
       VALUES ($1, 'shipment.status_changed', '{"data":{}}', 'DEAD', 'HTTP 503') RETURNING id`,
      [tenantId],
    );
    const id = event!.id;
    const activity = `/admin/api/exceptions/webhook/${id}/activity`;
    const loginAs = async (alternate = false) => {
      const login = await app.inject({ url: '/auth/login' });
      const cookie = String(login.headers['set-cookie']).split(';')[0]!;
      if (alternate) {
        const key = `sess:${cookie.split('=')[1]}`;
        const session = JSON.parse((await mod.redis.redis().get(key))!);
        await mod.redis.redis().set(key, JSON.stringify({ ...session, sub: 'second-admin', name: '第二位管理員' }), 'KEEPTTL');
      }
      const me = await app.inject({ url: '/auth/me', headers: { cookie } });
      return { cookie, 'x-csrf-token': me.json().csrf_token };
    };
    const [first, second] = await Promise.all([loginAs(), loginAs(true)]);
    const post = (headers: typeof first, payload: object) => app.inject({ method: 'POST', url: activity, headers, payload });
    expect((await app.inject({ url: activity })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: activity, headers: { cookie: first.cookie }, payload: { action: 'claim' } })).statusCode).toBe(403);

    const claims = await Promise.all([post(first, { action: 'claim' }), post(second, { action: 'claim' })]);
    expect(claims.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    const [owner, other] = claims[0]!.statusCode === 200 ? [first, second] : [second, first];
    expect((await post(owner, { action: 'claim' })).statusCode).toBe(200);
    expect((await post(other, { action: 'release' })).statusCode).toBe(409);
    expect((await post(owner, { action: 'note', note: '   ' })).statusCode).toBe(422);
    expect((await post(owner, { action: 'note', note: '已通知上游' })).statusCode).toBe(200);
    const findCase = async (assignment: string, headers = owner) => {
      const response = await app.inject({ url: `/admin/api/exceptions?kind=webhook&assignment=${assignment}`, headers });
      expect(response.statusCode).toBe(200);
      return response.json().data.find((row: { id: string }) => row.id === id);
    };
    expect(await findCase('mine')).toMatchObject({ is_mine: true, case_state: 'open', last_error: 'HTTP 503' });
    expect(await findCase('mine', other)).toBeUndefined();
    expect(await findCase('unassigned')).toBeUndefined();

    const retry = await app.inject({ method: 'POST', url: `/admin/api/outbox/${id}/redeliver?only_dead=true`, headers: owner });
    expect(retry.statusCode).toBe(200);
    expect(await findCase('mine')).toMatchObject({ case_state: 'pending', can_retry: false });
    expect((await mod.dispatcher.dispatchBatch(10, async () => new Response(null, { status: 204 }))).sent).toBe(1);
    expect(await findCase('mine')).toMatchObject({ case_state: 'recovered', last_error: 'HTTP 503' });

    const history = (await app.inject({ url: activity, headers: owner })).json().data;
    expect(history.map((entry: { action: string }) => entry.action)).toEqual(['retry', 'note', 'claim']);
    expect(history[1].note).toBe('已通知上游');
    expect((await post(owner, { action: 'release' })).statusCode).toBe(200);
    expect(await findCase('mine')).toBeUndefined();
    expect(await findCase('tracked', other)).toMatchObject({ owner_name: null, case_state: 'recovered' });
    expect((await post(other, { action: 'claim' })).statusCode).toBe(409);
  });

  it('previews a mixed bulk retry and rechecks eligibility when it is queued', async () => {
    const failed = (await create('bulk-failed', body({
      recipient: { name: '驗證失敗', phone: '0912345678', address: '台北市中正區1號' },
    }))).json().id;
    const pending = (await create('bulk-pending')).json().id;
    expect(await mod.submit.submitShipment(failed)).toBe('failed');
    const { rows: [webhook] } = await mod.db.db().query<{ id: string }>(
      `INSERT INTO outbox_events (tenant_id, event_type, payload, status)
       VALUES ($1, 'shipment.status_changed', '{"data":{}}', 'DEAD') RETURNING id`,
      [tenantId],
    );
    const login = await app.inject({ url: '/auth/login' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await app.inject({ url: '/auth/me', headers: { cookie } });
    const headers = { cookie, 'x-csrf-token': me.json().csrf_token };
    const items = [
      { kind: 'shipment', id: failed }, { kind: 'webhook', id: webhook!.id },
      { kind: 'shipment', id: pending }, { kind: 'shipment', id: failed },
    ];
    const url = '/admin/api/exceptions/batch-retry';
    expect((await app.inject({ method: 'POST', url, headers: { cookie }, payload: { mode: 'preview', items } })).statusCode).toBe(403);
    const run = async (mode: string) => {
      const response = await app.inject({ method: 'POST', url, headers, payload: { mode, items } });
      expect(response.statusCode).toBe(200);
      return response.json().data.map((row: { result: string }) => row.result);
    };
    expect(await run('preview')).toEqual(['eligible', 'eligible', 'skipped']);
    expect((await shipmentRow(failed)).status).toBe('FAILED');
    await app.inject({ method: 'POST', url: `/admin/api/outbox/${webhook!.id}/redeliver?only_dead=true`, headers });
    expect(await run('queue')).toEqual(['queued', 'skipped', 'skipped']);
    expect(await run('queue')).toEqual(['skipped', 'skipped', 'skipped']);
    expect((await shipmentRow(failed)).status).toBe('CREATED');
  });

  it('sends a signed tenant webhook test without creating a shipment event', async () => {
    const login = await app.inject({ url: '/auth/login' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await app.inject({ url: '/auth/me', headers: { cookie } });
    const headers = { cookie, 'x-csrf-token': me.json().csrf_token };
    const url = `/admin/api/tenants/${tenantId}/webhook-test`;
    const countOutbox = async () => (await mod.db.db().query('SELECT count(*) FROM outbox_events')).rows[0].count;
    const before = await countOutbox();
    const sender = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', sender);
    try {
      expect((await app.inject({ method: 'POST', url, headers: { cookie } })).statusCode).toBe(403);
      const result = await app.inject({ method: 'POST', url, headers });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({ delivered: true, http_status: 204, duration_ms: expect.any(Number) });
      const [target, request] = sender.mock.calls[0]!;
      expect(target).toBe('https://upstream.test/hook');
      expect(request?.redirect).toBe('manual');
      const wire = new Headers(request?.headers);
      const body = String(request?.body);
      expect(wire.get('x-signature')).toBe(createHmac('sha256', webhookSecret).update(body).digest('hex'));
      expect(wire.get('x-event-id')).toBe(result.json().event_id);
      expect(wire.get('x-event-type')).toBe('webhook.test');
      expect(JSON.parse(body)).toMatchObject({ id: result.json().event_id, type: 'webhook.test', data: { test: true } });
      expect((await app.inject({ method: 'POST', url, headers })).statusCode).toBe(429);
      expect(sender).toHaveBeenCalledTimes(1);

      await mod.redis.redis().del(`webhook-test:${tenantId}`);
      sender.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://otherwise.test/' } }));
      const redirected = await app.inject({ method: 'POST', url, headers });
      expect(redirected.json()).toMatchObject({ delivered: false, http_status: 302, error_code: 'http_error' });
      expect(sender).toHaveBeenCalledTimes(2);
      expect(await countOutbox()).toBe(before);
      const { rows } = await mod.db.db().query(
        "SELECT detail FROM audit_logs WHERE target_id = $1 AND action = 'tenant.webhook_test' ORDER BY id",
        [tenantId],
      );
      expect(rows.map((row) => row.detail.http_status)).toEqual([204, 302]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('previews home delivery CSV and imports only selected valid rows, once', async () => {
    const login = await app.inject({ url: '/auth/login' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await app.inject({ url: '/auth/me', headers: { cookie } });
    const headers = { cookie, 'x-csrf-token': me.json().csrf_token };
    const csv = '\uFEFF' + [
      'external_ref,recipient_name,recipient_phone,recipient_address,weight_g,items_summary',
      'CSV-READY,測試,0912345678,"台北市中正區測試路1號, 2樓",1200,"測試 ""品項"""',
      'CSV-BAD,測試,abcdefgh,測試路,1200,物品',
      'CSV-DUPLICATE,測試,0912345678,台北市中正區測試路1號,1200,物品',
      'CSV-DUPLICATE,測試,0912345678,桃園市桃園區測試路2號,1200,物品',
      'CSV-UNSELECTED,測試,0912345678,台北市中正區測試路1號,,物品',
      'CSV-WEIGHT,測試,0912345678,台北市中正區測試路1號,2147483648,物品',
    ].join('\r\n');
    const url = '/admin/api/shipments/import';
    const payload = { tenant_id: tenantId, carrier_account_id: mockAccountId, csv };
    expect((await app.inject({ method: 'POST', url, headers: { cookie }, payload: { ...payload, mode: 'preview' } })).statusCode).toBe(403);

    const send = (extra: object) => app.inject({ method: 'POST', url, headers, payload: { ...payload, ...extra } });
    const preview = await send({ mode: 'preview' });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().data).toEqual([
      expect.objectContaining({ row: 1, result: 'ready' }),
      expect.objectContaining({ row: 2, result: 'invalid', errors: expect.objectContaining({ 'recipient.phone': expect.any(String) }) }),
      expect.objectContaining({ row: 3, result: 'invalid', errors: expect.objectContaining({ external_ref: expect.any(String) }) }),
      expect.objectContaining({ row: 4, result: 'invalid' }),
      expect.objectContaining({ row: 5, result: 'ready' }),
      expect.objectContaining({ row: 6, result: 'invalid', errors: expect.objectContaining({ weight_g: expect.any(String) }) }),
    ]);
    const imported = () => mod.db.db().query("SELECT id, external_ref FROM shipments WHERE external_ref LIKE 'CSV-%'");
    expect((await imported()).rowCount).toBe(0);
    const results = await Promise.all([send({ mode: 'import', rows: [1, 2] }), send({ mode: 'import', rows: [1, 2] })]);
    expect(results.map((response) => response.statusCode)).toEqual([200, 200]);
    expect(results.map((response) => response.json().data[0].result).sort()).toEqual(['created', 'existing']);
    expect(results[0]!.json().data[1].result).toBe('invalid');
    expect(results[0]!.json().data[4].result).toBe('not_selected');
    const { rows: [row], rowCount } = await imported();
    expect(rowCount).toBe(1);
    expect(row).toMatchObject({ external_ref: 'CSV-READY' });
    const job = await mod.queues.queue(mod.queues.QUEUE.submitShipment).getJob(`submit-${row!.id}-0`);
    expect(job?.data).toEqual({ shipmentId: row!.id });
    expect((await mod.repo.getPackage(row!.id))?.weight_g).toBe(1200);
    expect((await shipmentRow(row!.id)).recipient.address).toBe('台北市中正區測試路1號, 2樓');
    expect((await send({ mode: 'preview' })).json().data[0]).toMatchObject({ result: 'existing', shipment_id: row!.id });
    expect((await send({ mode: 'preview', csv: csv.replace('1200,"測試', '1400,"測試') })).json().data[0].result).toBe('conflict');
    expect((await send({ mode: 'preview', csv: 'external_ref,recipient_name\nCSV-1,測試' })).statusCode).toBe(400);
  });

  it('shares only customer tracking status and invalidates rotated, expired and revoked links', async () => {
    const id = (await create('public-tracking-link')).json().id;
    const path = `/admin/api/shipments/${id}/tracking-link`;
    expect((await app.inject({ url: path })).statusCode).toBe(401);

    const login = await app.inject({ url: '/auth/login' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await app.inject({ url: '/auth/me', headers: { cookie } });
    const headers = { cookie, 'x-csrf-token': me.json().csrf_token };
    const issue = () => app.inject({ method: 'POST', url: path, headers });
    const lookup = (token: string) => app.inject({ method: 'POST', url: '/public/tracking', payload: { token } });
    expect((await app.inject({ method: 'POST', url: path, headers: { cookie } })).statusCode).toBe(403);
    expect((await app.inject({ url: path, headers })).json()).toEqual({ active: false, expires_at: null });
    expect((await lookup('malformed')).statusCode).toBe(404);

    const first = await issue();
    expect(first.statusCode).toBe(201);
    expect(first.headers['cache-control']).toBe('no-store');
    const link = new URL(first.json().url);
    expect(link.pathname).toBe('/track');
    expect(link.search).toBe('');
    const token = link.hash.slice(1);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Date(first.json().expires_at).getTime() - Date.now()).toBeGreaterThan(6 * 86400_000);
    const stored = await mod.db.db().query('SELECT token_hash FROM public_tracking_links WHERE shipment_id = $1', [id]);
    expect(stored.rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect((await app.inject({ url: path, headers })).json()).toEqual({ active: true, expires_at: first.json().expires_at });

    const initial = await lookup(token);
    expect(initial.statusCode).toBe(200);
    expect(initial.headers['cache-control']).toBe('no-store');
    expect(initial.json()).toEqual({ status: 'CREATED', updated_at: expect.any(String) });
    await mod.submit.submitShipment(id);
    expect((await lookup(token)).json()).toEqual({ status: 'LABEL_PENDING', updated_at: expect.any(String) });

    const second = await issue();
    const rotated = new URL(second.json().url).hash.slice(1);
    expect(rotated).not.toBe(token);
    expect((await lookup(token)).statusCode).toBe(404);
    expect((await lookup(rotated)).statusCode).toBe(200);
    await mod.db.db().query("UPDATE public_tracking_links SET expires_at = now() - interval '1 second' WHERE shipment_id = $1", [id]);
    const expired = await lookup(rotated);
    expect(expired.statusCode).toBe(404);
    expect(expired.headers['cache-control']).toBe('no-store');
    expect((await app.inject({ url: path, headers })).json()).toMatchObject({ active: false });

    const fresh = new URL((await issue()).json().url).hash.slice(1);
    expect((await app.inject({ method: 'DELETE', url: path, headers })).statusCode).toBe(204);
    expect((await lookup(fresh)).statusCode).toBe(404);
    expect((await app.inject({ url: path, headers })).json()).toEqual({ active: false, expires_at: null });
    const audit = await mod.db.db().query(
      "SELECT action, detail FROM audit_logs WHERE target_id = $1 AND action LIKE 'shipment.tracking_link_%' ORDER BY id",
      [id],
    );
    expect(audit.rows.map((row) => row.action)).toEqual([
      'shipment.tracking_link_issued', 'shipment.tracking_link_issued', 'shipment.tracking_link_issued', 'shipment.tracking_link_revoked',
    ]);
    expect(JSON.stringify(audit.rows)).not.toContain(fresh);
  });

  it('returns original error rows and accepts corrected CSV without creating duplicates', async () => {
    const login = await app.inject({ url: '/auth/login' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await app.inject({ url: '/auth/me', headers: { cookie } });
    const headers = { cookie, 'x-csrf-token': me.json().csrf_token };
    const columns = 'recipient_name,external_ref,recipient_phone,recipient_address';
    const source = [
      columns,
      '王小明,CORRECTION-OK,0912345678,台北市中正區仁愛路1號',
      '王小明,=CORRECTION-FIX,abcdefgh,"台北市中正區仁愛路1號, 2樓"',
      "測試,'CORRECTION-EXTRA,0912345678,台北市中正區仁愛路1號,附註",
    ].join('\r\n');
    const run = async (csv: string, rows?: number[]) => {
      const response = await app.inject({
        method: 'POST',
        url: '/admin/api/shipments/import',
        headers,
        payload: {
          csv, tenant_id: tenantId, carrier_account_id: mockAccountId,
          ...(rows ? { mode: 'import', rows } : { mode: 'preview' }),
        },
      });
      expect(response.statusCode).toBe(200);
      return response.json();
    };

    const result = await run(source, [1, 2, 3]);
    expect(result.columns).toEqual(columns.split(','));
    expect(result.data[0].result).toBe('created');
    expect(result.data[0].correction).toBeUndefined();
    expect(result.data[1].correction).toEqual({
      original_row: 2, fields: ['王小明', '=CORRECTION-FIX', 'abcdefgh', '台北市中正區仁愛路1號, 2樓'], extra_fields: '',
    });
    expect(result.data[2].correction).toMatchObject({ original_row: 3, extra_fields: '["附註"]' });

    const correctionHeader = columns + ',import_row,import_error,import_extra_fields';
    const withExtra = [correctionHeader,
      "測試,''CORRECTION-EXTRA,0912345678,台北市中正區仁愛路1號,3,欄數不符,附註",
    ].join('\r\n');
    expect((await run(withExtra)).data[0]).toMatchObject({
      result: 'invalid', correction: { original_row: 3, fields: ['測試', "'CORRECTION-EXTRA", '0912345678', '台北市中正區仁愛路1號'] },
      errors: { import_extra_fields: expect.any(String) },
    });

    const corrected = [
      correctionHeader,
      "王小明,'=CORRECTION-FIX,'0912345678,台北市中正區仁愛路1號,2,舊錯誤說明,",
      "測試,''CORRECTION-EXTRA,0912345678,台北市中正區仁愛路1號,3,舊錯誤說明,",
    ].join('\r\n');
    expect((await run(corrected)).data.map((row: { result: string }) => row.result)).toEqual(['ready', 'ready']);
    expect((await run(corrected, [1, 2])).data.map((row: { result: string }) => row.result)).toEqual(['created', 'created']);
    expect((await run(corrected, [1, 2])).data.map((row: { result: string }) => row.result)).toEqual(['existing', 'existing']);
    const { rows } = await mod.db.db().query(
      "SELECT external_ref FROM shipments WHERE external_ref LIKE '%CORRECTION-%' ORDER BY external_ref",
    );
    expect(rows.map((row) => row.external_ref)).toEqual(["'CORRECTION-EXTRA", '=CORRECTION-FIX', 'CORRECTION-OK']);
  });

  it('pauses new orders across entry points while existing shipments continue', async () => {
    const original = (await create('intake-original')).json().id;
    const login = await app.inject({ url: '/auth/login' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await app.inject({ url: '/auth/me', headers: { cookie } });
    const headers = { cookie, 'x-csrf-token': me.json().csrf_token };
    const url = `/admin/api/carrier-accounts/${mockAccountId}/intake`;
    const toggle = (accepting_new_shipments: boolean) => app.inject({
      method: 'PATCH', url, headers, payload: { accepting_new_shipments },
    });
    expect((await app.inject({ method: 'PATCH', url, headers: { cookie }, payload: { accepting_new_shipments: false } })).statusCode).toBe(403);

    const pause = await toggle(false);
    expect(pause.statusCode).toBe(200);
    expect(pause.json()).toMatchObject({ id: mockAccountId, intake_paused_at: expect.any(String) });
    expect((await toggle(false)).json()).toEqual(pause.json());
    const accounts = await app.inject({ url: `/admin/api/carrier-accounts?tenant_id=${tenantId}`, headers });
    expect(accounts.json().data).toEqual(expect.arrayContaining([expect.objectContaining(pause.json())]));

    const defaultBlocked = await create('intake-default-blocked');
    expect(defaultBlocked.statusCode).toBe(409);
    expect(defaultBlocked.json().error).toMatchObject({ code: 'carrier_account_intake_paused', message: expect.stringContaining('暫停接單') });
    const adminBlocked = await app.inject({
      method: 'POST', url: '/admin/api/shipments', headers,
      payload: { ...body({ carrier_account_id: mockAccountId }), tenant_id: tenantId, idempotency_key: 'intake-admin-blocked' },
    });
    expect(adminBlocked.statusCode).toBe(409);
    expect(adminBlocked.json().error.code).toBe('carrier_account_intake_paused');
    const csv = 'external_ref,recipient_name,recipient_phone,recipient_address\nINTAKE-CSV,測試,0912345678,台北市中正區測試路1號';
    for (const mode of ['preview', 'import']) {
      const blocked = await app.inject({
        method: 'POST', url: '/admin/api/shipments/import', headers,
        payload: { mode, tenant_id: tenantId, carrier_account_id: mockAccountId, csv, ...(mode === 'import' ? { rows: [1] } : {}) },
      });
      expect(blocked.statusCode).toBe(200);
      expect(blocked.json().data).toEqual([{ row: 1, external_ref: 'INTAKE-CSV', result: 'blocked', message: expect.stringContaining('暫停接單') }]);
    }
    expect((await mod.db.db().query("SELECT 1 FROM shipments WHERE external_ref = 'INTAKE-CSV'")).rowCount).toBe(0);
    const replay = await create('intake-original');
    expect(replay.statusCode).toBe(200);
    expect(replay.json().id).toBe(original);
    expect(await mod.submit.submitShipment(original)).toBe('submitted');
    const current = await shipmentRow(original);
    expect((await sendMockCallback(current.tracking_number!, 'M10', new Date().toISOString())).statusCode).toBe(200);
    await processPendingCallbacks();
    expect((await shipmentRow(original)).status).toBe('PICKED_UP');

    const alternative = await mod.db.tx((client) => mod.repo.createCarrierAccount({
      tenant_id: tenantId, carrier_code: 'MOCK', name: '備用宅配', credentials: { callbackSecret },
      is_sandbox: true, is_default: false, sender_info: { name: '測試', phone: '0912345678' },
    }, client));
    const alternate = await create('intake-alternative', body({ carrier_account_id: alternative }));
    expect(alternate.statusCode).toBe(202);
    expect((await shipmentRow(alternate.json().id)).carrier_account_id).toBe(alternative);

    expect((await toggle(true)).json()).toEqual({ id: mockAccountId, intake_paused_at: null });
    expect((await create('intake-default-blocked')).statusCode).toBe(202);
    const audit = await mod.db.db().query(
      "SELECT action, actor, created_at FROM audit_logs WHERE target_id = $1 ORDER BY id",
      [mockAccountId],
    );
    expect(audit.rows).toEqual([
      expect.objectContaining({ action: 'carrier_account.intake_paused', actor: 'admin:dev@localhost', created_at: expect.any(Date) }),
      expect.objectContaining({ action: 'carrier_account.intake_resumed', actor: 'admin:dev@localhost', created_at: expect.any(Date) }),
    ]);
  });

  it('rechecks the intake gate before inserting when a pause races a new order', async () => {
    const blocker = await mod.db.db().connect();
    let attempt: Promise<Awaited<ReturnType<typeof create>>> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query('UPDATE carrier_accounts SET intake_paused_at = now() WHERE id = $1', [mockAccountId]);
      // 預覽會讀到上一版未暫停的帳號，直到建單 transaction 取得鎖才看到暫停狀態。
      attempt = Promise.resolve(create('intake-race'));
      await expect.poll(async () => {
        const { rows: [row] } = await mod.db.db().query<{ blocked: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND query LIKE 'SELECT intake_paused_at FROM carrier_accounts%') AS blocked`,
        );
        return row?.blocked;
      }, { timeout: 3000 }).toBe(true);
      await blocker.query('COMMIT');
      const result = await attempt;
      expect(result.statusCode).toBe(409);
      expect(result.json().error.code).toBe('carrier_account_intake_paused');
      expect((await mod.db.db().query("SELECT 1 FROM shipments WHERE idempotency_key = 'intake-race'")).rowCount).toBe(0);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      await attempt;
      await mod.db.db().query('UPDATE carrier_accounts SET intake_paused_at = NULL WHERE id = $1', [mockAccountId]);
    }
  });

  it('records one warehouse receipt after the carrier returns the shipment', async () => {
    const id = (await create('return-receipt', body({ external_ref: 'RETURN-RECEIPT-CHECK' }))).json().id;
    await mod.submit.submitShipment(id);
    await mod.label.fetchLabel(id);
    const trackingNumber = (await shipmentRow(id)).tracking_number!;
    const list = '/admin/api/returns';
    const receive = `${list}/${id}/receive`;
    expect((await app.inject({ url: list })).statusCode).toBe(401);
    const loginAs = async (second = false) => {
      const login = await app.inject({ url: '/auth/login' });
      const cookie = String(login.headers['set-cookie']).split(';')[0]!;
      if (second) {
        const key = `sess:${cookie.split('=')[1]}`;
        const session = JSON.parse((await mod.redis.redis().get(key))!);
        await mod.redis.redis().set(key, JSON.stringify({ ...session, sub: 'warehouse-second', name: '倉管乙', email: 'warehouse2@localhost' }), 'KEEPTTL');
      }
      const me = await app.inject({ url: '/auth/me', headers: { cookie } });
      return { cookie, 'x-csrf-token': me.json().csrf_token };
    };
    const [first, second] = await Promise.all([loginAs(), loginAs(true)]);
    const post = (headers: typeof first, note: string) => app.inject({
      method: 'POST', url: receive, headers, payload: { note },
    });
    const find = async (state: string, q = 'receipt-check') => {
      const response = await app.inject({
        url: `${list}?${new URLSearchParams({ state, q, tenant_id: tenantId })}`, headers: first,
      });
      expect(response.statusCode).toBe(200);
      return response.json().data;
    };
    expect((await app.inject({ method: 'POST', url: receive, headers: { cookie: first.cookie } })).statusCode).toBe(403);
    expect((await post(first, '')).statusCode).toBe(409);
    expect(await find('pending')).toEqual([]);

    const progress = async (code: string, time: Date) => {
      expect((await sendMockCallback(trackingNumber, code, time.toISOString())).statusCode).toBe(200);
      await processPendingCallbacks();
    };
    const base = Math.floor(Date.now() / 1000) * 1000;
    await progress('M10', new Date(base - 3000));
    await progress('M60', new Date(base - 2000));
    expect(await find('returning', trackingNumber)).toEqual([expect.objectContaining({
      id, carrier_status: 'RETURNING', received_at: null,
    })]);
    expect((await post(first, '尚未收回')).statusCode).toBe(409);

    const returned = new Date(base - 1000);
    await progress('M70', returned);
    const pending = await find('pending', id);
    expect(pending).toEqual([expect.objectContaining({ id, carrier_status: 'RETURNED', received_at: null })]);
    expect(Date.parse(pending[0].carrier_updated_at)).toBe(returned.getTime());
    const outboxCount = async () => (await mod.db.db().query('SELECT count(*) FROM outbox_events')).rows[0].count;
    const before = await outboxCount();
    const results = await Promise.all([post(first, '倉庫甲確認'), post(second, '倉庫乙確認')]);
    expect(results.map((result) => result.statusCode).sort()).toEqual([200, 201]);
    const confirmed = results.find((result) => result.statusCode === 201)!.json();
    expect(confirmed).toMatchObject({ replayed: false, receipt: { shipment_id: id, received_at: expect.any(String) } });
    expect(results.find((result) => result.statusCode === 200)!.json()).toEqual({ replayed: true, receipt: confirmed.receipt });
    expect(await find('pending')).toEqual([]);
    expect(await find('received')).toEqual([expect.objectContaining({
      id, carrier_status: 'RETURNED', received_at: confirmed.receipt.received_at,
      received_by: confirmed.receipt.received_by, note: confirmed.receipt.note,
    })]);
    expect((await shipmentRow(id)).status).toBe('RETURNED');
    expect(await outboxCount()).toBe(before);
    const audit = await mod.db.db().query(
      "SELECT 1 FROM audit_logs WHERE action = 'shipment.return_received' AND target_id = $1",
      [id],
    );
    expect(audit.rowCount).toBe(1);
  });

  it('edits unsent shipment details and serializes draft edits against carrier submission', async () => {
    const payload = body({ external_ref: 'DRAFT-EDITS' });
    const id = (await create('draft-edits', payload)).json().id;
    const login = await app.inject({ url: '/auth/login' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await app.inject({ url: '/auth/me', headers: { cookie } });
    const admin = { cookie, 'x-csrf-token': me.json().csrf_token };
    const detail = `/admin/api/shipments/${id}`;
    const edit = (revision: number, updates: Record<string, unknown>, target = id) =>
      app.inject({ method: 'PATCH', url: `/admin/api/shipments/${target}/draft`, headers: admin, payload: { revision, ...updates } });
    expect((await app.inject({ method: 'PATCH', url: detail + '/draft', headers: { cookie }, payload: { revision: 0, weight_g: 2500 } })).statusCode).toBe(403);
    expect((await app.inject({ url: detail, headers: admin })).json().draft_edit).toEqual({ allowed: true, revision: 0 });
    expect((await edit(0, { phone: 'abcdefgh', address: '無縣市', weight_g: 2500 })).statusCode).toBe(422);
    expect((await mod.repo.getPackage(id))?.weight_g).toBe(1200);
    const saved = await edit(0, { phone: '0987-654-321', address: '100台北市中正區測試路10號', weight_g: 2500 });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      revision: 1, weight_g: 2500,
      shipment: { recipient: { phone: '0987654321', zip: '100', address: '台北市中正區測試路10號' } },
    });
    expect(await mod.repo.getPackage(id)).toMatchObject({ weight_g: 2500, length_cm: 30, width_cm: 20, height_cm: 10 });
    expect((await edit(0, { weight_g: 3000 })).json().error.code).toBe('shipment_draft_changed');
    expect((await edit(1, { weight_g: 2500 })).json().revision).toBe(1);
    const replayed = await create('draft-edits', payload);
    expect(replayed.statusCode).toBe(200);
    expect(replayed.headers['idempotent-replayed']).toBe('true');
    expect(replayed.json()).toMatchObject({ id });
    const upstream = await app.inject({ url: `/v1/shipments/${id}`, headers: headers() });
    expect(upstream.json()).toMatchObject({ recipient: { phone: '0987654321' } });

    const { carriers, CarrierRegistry, setCarrierRegistry } = await import('../../src/carriers/carrier.registry.js');
    const previousRegistry = carriers();
    const adapter = new mod.mock.MockAdapter('http://localhost:4310');
    const createAtCarrier = adapter.createShipment.bind(adapter);
    let release: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const sentToCarrier = vi.spyOn(adapter, 'createShipment').mockImplementation(async (input, account) => {
      await waiting;
      return createAtCarrier(input, account);
    });
    setCarrierRegistry(new CarrierRegistry().register(adapter));
    const submission = mod.submit.submitShipment(id);
    try {
      await expect.poll(() => sentToCarrier.mock.calls.length).toBe(1);
      expect(sentToCarrier.mock.calls[0]?.[0]).toMatchObject({
        recipient: { phone: '0987654321', address: '台北市中正區測試路10號' },
        package: { weight_g: 2500 },
      });
      const locked = await edit(1, { weight_g: 3500 });
      expect(locked.statusCode).toBe(409);
      expect(locked.json().error.code).toBe('shipment_draft_locked');
    } finally {
      release();
      try {
        await submission;
      } finally {
        setCarrierRegistry(previousRegistry);
      }
    }
    expect(await submission).toBe('submitted');
    expect((await app.inject({ url: detail, headers: admin })).json().draft_edit).toEqual({ allowed: false, revision: 1 });
    const { rows } = await mod.db.db().query(
      "SELECT detail FROM audit_logs WHERE action = 'shipment.draft_edited' AND target_id = $1",
      [id],
    );
    expect(rows).toEqual([{ detail: { fields: ['recipient.phone', 'recipient.address', 'recipient.zip', 'package.weight_g'] } }]);

    const failed = (await create('draft-already-attempted', body({
      recipient: { name: '驗證失敗', phone: '0912345678', address: '台北市中正區1號' },
    }))).json().id;
    expect(await mod.submit.submitShipment(failed)).toBe('failed');
    expect((await app.inject({ method: 'POST', url: `/admin/api/shipments/${failed}/retry`, headers: admin })).statusCode).toBe(200);
    expect((await shipmentRow(failed)).attempt_count).toBe(0);
    expect((await edit(0, { weight_g: 900 }, failed)).json().error.code).toBe('shipment_draft_locked');
  });

  it('creates one handoff batch and tracks nine handed-over parcels and one missing parcel', async () => {
    const shipments = await Promise.all(Array.from({ length: 10 }, async (_, i) => {
      const id = (await create(`handoff-${i}`, body({ external_ref: `HANDOFF-TEST-${i}` }))).json().id;
      expect(await mod.submit.submitShipment(id)).toBe('submitted');
      expect(await mod.label.fetchLabel(id)).toBe('stored');
      return (await shipmentRow(id));
    }));
    const ids = shipments.map((shipment) => shipment.id);
    const unready = (await create('handoff-not-ready')).json().id;
    const login = await app.inject({ url: '/auth/login' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await app.inject({ url: '/auth/me', headers: { cookie } });
    const headers = { cookie, 'x-csrf-token': me.json().csrf_token };
    const root = '/admin/api/handoffs';
    const candidates = async () => (await app.inject({ url: root + '/candidates?q=HANDOFF-TEST', headers })).json().data;
    const batch = (shipment_ids: string[]) => app.inject({ method: 'POST', url: root, headers, payload: { shipment_ids } });
    expect((await app.inject({ url: root })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: root, headers: { cookie }, payload: { shipment_ids: ids } })).statusCode).toBe(403);
    expect(await candidates()).toHaveLength(10);
    expect((await batch([ids[0]!, unready])).json().error.code).toBe('handoff_not_ready');
    expect((await app.inject({ url: root, headers })).json().data).toHaveLength(0);

    const submissions = await Promise.all([batch(ids), batch([...ids].reverse())]);
    expect(submissions.map((response) => response.statusCode).sort()).toEqual([201, 409]);
    const winner = submissions.find((response) => response.statusCode === 201)!;
    const path = `${root}/${winner.json().id}`;
    const detail = async () => (await app.inject({ url: path, headers })).json();
    const mark = (id: string, status: string) => app.inject({
      method: 'PATCH', url: `${path}/items/${id}`, headers, payload: { status },
    });
    expect((await detail()).items).toHaveLength(10);
    expect(await candidates()).toEqual([]);
    const events = async () => (await mod.db.db().query('SELECT count(*) FROM outbox_events')).rows[0].count;
    const before = await events();

    const sameCheck = await Promise.all([mark(ids[0]!, 'HANDED_OVER'), mark(ids[0]!, 'HANDED_OVER')]);
    expect(sameCheck.map((response) => response.json().replayed).sort()).toEqual([false, true]);
    expect(sameCheck[0]!.json()).toMatchObject({ checked_at: expect.any(String), checked_by: '本機開發者' });
    expect((await mark(ids[0]!, 'MISSING')).statusCode).toBe(409);
    for (const id of ids.slice(1, 9)) expect((await mark(id, 'HANDED_OVER')).statusCode).toBe(200);
    expect((await mark(ids[9]!, 'MISSING')).statusCode).toBe(200);
    const done = await detail();
    expect(done.items.filter((item: { status: string }) => item.status === 'HANDED_OVER')).toHaveLength(9);
    expect(done.items.filter((item: { status: string }) => item.status === 'MISSING')).toEqual([expect.objectContaining({ shipment_id: ids[9] })]);
    expect(done.items.every((item: { carrier_status: string }) => item.carrier_status === 'READY_TO_SHIP')).toBe(true);
    expect(await events()).toBe(before);
    expect((await mod.db.db().query("SELECT 1 FROM audit_logs WHERE action = 'shipment.handoff_confirmed' AND target_id = $1", [ids[0]])).rowCount).toBe(1);
    expect(await candidates()).toEqual([expect.objectContaining({ id: ids[9] })]);

    expect((await batch([ids[9]!])).statusCode).toBe(201);
    expect((await detail()).items.find((item: { shipment_id: string }) => item.shipment_id === ids[9]).status).toBe('MISSING');
    expect((await sendMockCallback(shipments[0]!.tracking_number!, 'M10', new Date().toISOString())).statusCode).toBe(200);
    await processPendingCallbacks();
    expect((await detail()).items.find((item: { shipment_id: string }) => item.shipment_id === ids[0]))
      .toMatchObject({ status: 'HANDED_OVER', carrier_status: 'PICKED_UP' });
  });

  it('filters overdue exception work by assignment and restarts the clock after human activity', async () => {
    const login = await app.inject({ url: '/auth/login' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const me = await app.inject({ url: '/auth/me', headers: { cookie } });
    const headers = { cookie, 'x-csrf-token': me.json().csrf_token };
    const pool = mod.db.db();
    const { rows: events } = await pool.query<{ id: string }>(
      `INSERT INTO outbox_events (tenant_id, event_type, payload, status, last_error, last_attempt_at)
       VALUES ($1, 'shipment.status_changed', '{"data":{}}', 'DEAD', 'HTTP 503', now() - interval '10 hours'),
              ($1, 'shipment.status_changed', '{"data":{}}', 'DEAD', 'HTTP 503', now() - interval '3 hours')
       RETURNING id`,
      [tenantId],
    );
    const [stale, fresh] = events.map((event) => event.id);
    const root = '/admin/api/exceptions';
    const exceptions = async (filters = 'overdue=true') => {
      const response = await app.inject({ url: `${root}?${filters}`, headers });
      expect(response.statusCode).toBe(200);
      expect(response.json().overdue_hours).toBe(6);
      return response.json().data as { id: string; kind: string }[];
    };
    const activity = (kind: string, id: string, action: string, note?: string) => app.inject({
      method: 'POST', url: `${root}/${kind}/${id}/activity`, headers, payload: { action, note },
    });
    const idFor = (id: string | undefined) => expect.objectContaining({ id });
    const unassigned = await exceptions('overdue=true&assignment=unassigned&kind=webhook');
    expect(unassigned).toEqual(expect.arrayContaining([expect.objectContaining({ id: stale, is_overdue: true, last_follow_up_at: null })]));
    expect(unassigned).not.toContainEqual(idFor(fresh));

    expect((await activity('webhook', stale!, 'claim')).statusCode).toBe(200);
    expect(await exceptions('overdue=true&assignment=mine')).not.toContainEqual(idFor(stale));
    await pool.query("UPDATE exception_cases SET opened_at = now() - interval '9 hours' WHERE outbox_event_id = $1", [stale]);
    await pool.query(
      `UPDATE exception_case_activity SET created_at = now() - interval '9 hours'
       WHERE case_id = (SELECT id FROM exception_cases WHERE outbox_event_id = $1)`,
      [stale],
    );
    expect(await exceptions('overdue=true&assignment=mine&kind=webhook')).toContainEqual(
      expect.objectContaining({ id: stale, is_mine: true, last_follow_up_at: expect.any(String) }),
    );
    expect((await activity('webhook', stale!, 'note', '已聯絡接收端')).statusCode).toBe(200);
    expect(await exceptions('overdue=true&assignment=mine')).not.toContainEqual(idFor(stale));
    await pool.query(
      `UPDATE exception_case_activity SET created_at = now() - interval '8 hours'
       WHERE action = 'note' AND case_id = (SELECT id FROM exception_cases WHERE outbox_event_id = $1)`,
      [stale],
    );

    const retry = await app.inject({
      method: 'POST', url: `/admin/api/outbox/${stale}/redeliver?only_dead=true`, headers,
    });
    expect(retry.statusCode).toBe(200);
    const pending = await exceptions('kind=webhook&assignment=mine');
    expect(pending).toContainEqual(expect.objectContaining({
      id: stale, case_state: 'pending', is_overdue: false, last_follow_up_at: expect.any(String),
    }));
    await pool.query(
      "UPDATE audit_logs SET created_at = now() - interval '7 hours' WHERE action = 'outbox.redeliver' AND detail->>'event_id' = $1",
      [stale],
    );
    expect(await exceptions('overdue=true')).toContainEqual(expect.objectContaining({ id: stale, case_state: 'pending' }));
    expect((await mod.dispatcher.dispatchBatch(10, async () => new Response(null, { status: 204 }))).sent).toBe(1);
    expect(await exceptions('overdue=true&assignment=mine')).not.toContainEqual(idFor(stale));
    expect(await exceptions('kind=webhook&assignment=mine')).toContainEqual(
      expect.objectContaining({ id: stale, case_state: 'recovered', is_overdue: false }),
    );

    const shipment = (await create('overdue-shipment', body({
      recipient: { name: '驗證失敗', phone: '0912345678', address: '台北市中正區1號' },
    }))).json().id;
    expect(await mod.submit.submitShipment(shipment)).toBe('failed');
    await pool.query("UPDATE shipments SET updated_at = now() - interval '7 hours' WHERE id = $1", [shipment]);
    expect(await exceptions('overdue=true&assignment=unassigned&kind=shipment')).toContainEqual(idFor(shipment));
    expect((await activity('shipment', shipment, 'claim')).statusCode).toBe(200);
    await pool.query("UPDATE exception_cases SET opened_at = now() - interval '9 hours' WHERE shipment_id = $1", [shipment]);
    await pool.query(
      `UPDATE exception_case_activity SET created_at = now() - interval '9 hours'
       WHERE case_id = (SELECT id FROM exception_cases WHERE shipment_id = $1)`,
      [shipment],
    );
    expect(await exceptions('overdue=true&assignment=mine&kind=shipment')).toContainEqual(idFor(shipment));
    expect((await app.inject({ method: 'POST', url: `/admin/api/shipments/${shipment}/retry`, headers })).statusCode).toBe(200);
    expect(await exceptions('overdue=true&assignment=mine&kind=shipment')).not.toContainEqual(idFor(shipment));
  });

  it('healthz', async () => {
    const r = await app.inject({ method: 'GET', url: '/healthz' });
    expect(r.json()).toEqual({ ok: true, checks: { db: 'ok', redis: 'ok' } });
  });
});
