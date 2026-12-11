import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../api/auth/session.js';
import { carrierList, parseOrThrow } from '../api/v1/routes.js';
import { carriers } from '../carriers/carrier.registry.js';
import { MOCK_STATUS_CODES, buildMockCallback } from '../carriers/mock/mock.adapter.js';
import { config } from '../config.js';
import { createStoreMapSession } from '../domain/cvs/store-map.js';
import { canEditShipmentDraft, editDraftSchema, editShipmentDraft } from '../domain/shipment/draft.js';
import { labelSignedUrl, mergeLabels } from '../domain/shipment/labels.js';
import { serializeShipment, serializeTrackingEvent } from '../domain/shipment/serialize.js';
import { cancelShipment, createShipment, retryShipment, type Actor } from '../domain/shipment/shipment.service.js';
import { allowedNext } from '../domain/shipment/state-machine.js';
import { SHIPMENT_STATUSES } from '../domain/shipment/types.js';
import { receiveCallback } from '../domain/tracking/callbacks.js';
import { randomToken } from '../infra/crypto/secrets.js';
import { db, tx } from '../infra/db/pool.js';
import {
  audit,
  createApiKey,
  createCarrierAccount,
  createTenant,
  getCarrierAccount,
  getPackage,
  getShipment,
  getTenant,
  listApiKeys,
  listCarrierAccounts,
  listShipments,
  listTenants,
  listTrackingEvents,
  revokeApiKey,
  updateTenant,
} from '../infra/db/repositories.js';
import { redis } from '../infra/redis.js';
import { enqueueFetchLabelForce, requeueCallback } from '../infra/queue/queues.js';
import { HttpError, badRequest, notFound } from '../lib/errors.js';
import { toTaipeiIso } from '../lib/time.js';
import { deliverWebhook } from '../outbox/deliver.js';
import { redeliverWebhook } from '../outbox/redeliver.js';
import { webhookEnvelope, type OutboxRow } from '../outbox/outbox.js';
import { registerTrackingReconciliation } from './tracking-reconciliation.js';
import { exceptionTarget, registerExceptionCases, validBigintId } from './exception-cases.js';
import { registerShippingPerformance } from './shipping-performance.js';
import { registerShipmentImport } from './shipment-import.js';
import { registerReturnReceipts } from './return-receipts.js';
import { registerHandoffBatches } from './handoff-batches.js';
import { registerAdminTrackingLinks } from '../api/tracking-link.js';

const actorOf = (req: { admin?: { email: string | null; sub: string } }): Actor => ({
  id: `admin:${req.admin?.email ?? req.admin?.sub}`,
});

const iso = <T extends object>(row: T, keys: (keyof T)[]) => {
  const out: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const k of keys) out[k as string] = toTaipeiIso(row[k] as unknown as Date | null);
  return out;
};


const tenantOut = (t: Awaited<ReturnType<typeof listTenants>>[number]) => ({
  ...iso(t, ['created_at']),
  webhook_secret: `${t.webhook_secret.slice(0, 10)}…`,
});

export async function adminRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAdmin);
  registerTrackingReconciliation(app);
  registerShippingPerformance(app);
  registerExceptionCases(app);
  registerShipmentImport(app, actorOf);
  registerAdminTrackingLinks(app, actorOf);
  registerReturnReceipts(app, actorOf);
  registerHandoffBatches(app, actorOf);

  app.get('/dashboard', async () => {
    const [byStatus, outbox, callbacks, recentFailed] = await Promise.all([
      db().query<{ status: string; n: string }>('SELECT status, count(*) AS n FROM shipments GROUP BY status'),
      db().query<{ status: string; n: string }>('SELECT status, count(*) AS n FROM outbox_events GROUP BY status'),
      db().query<{ n: string }>(
        `SELECT count(*) AS n FROM carrier_callbacks WHERE error IS NOT NULL AND received_at > now() - interval '24 hours'`,
      ),
      db().query(
        `SELECT id, external_ref, carrier_code, last_error, updated_at FROM shipments
         WHERE status = 'FAILED' ORDER BY updated_at DESC LIMIT 5`,
      ),
    ]);
    return {
      shipments_by_status: Object.fromEntries(byStatus.rows.map((r) => [r.status, Number(r.n)])),
      outbox_by_status: Object.fromEntries(outbox.rows.map((r) => [r.status, Number(r.n)])),
      callback_errors_24h: Number(callbacks.rows[0]?.n ?? 0),
      recent_failed: recentFailed.rows.map((r) => iso(r, ['updated_at'])),
      env: config().APP_ENV,
      mock_carrier: config().mockCarrierEnabled,
    };
  });

  app.get('/exceptions', async (req) => {
    const { kind, offset, limit, assignment, overdue } = parseOrThrow(
      z.object({
        kind: z.enum(['shipment', 'webhook', 'label', 'callback']).optional(),
        assignment: z.enum(['mine', 'unassigned', 'tracked']).optional(),
        overdue: z.literal('true').optional(),
        offset: z.coerce.number().int().min(0).max(2147483647).default(0),
        limit: z.coerce.number().int().min(1).max(100).default(30),
      }),
      req.query,
    );
    const overdueHours = config().EXCEPTION_OVERDUE_HOURS;
    const r = await db().query(
      `SELECT kind, id, tenant_name, shipment_id, external_ref, description, attempt_count, last_error, last_attempt_at, created_at, can_retry,
         case_id, owner_name, COALESCE(owner_sub = $5, FALSE) AS is_mine, case_state,
         follow_up.at AS last_follow_up_at, attention.since AS attention_since, deadline.is_overdue
       FROM (
         SELECT 'shipment' AS kind, s.id::text AS id, t.name AS tenant_name, s.id::text AS shipment_id,
           s.external_ref, s.carrier_code AS description, s.attempt_count, COALESCE(s.last_error, ec.initial_error) AS last_error,
           s.updated_at AS last_attempt_at, s.created_at, (s.status = 'FAILED') AS can_retry,
           ec.id AS case_id, ec.owner_sub, ec.owner_name, ec.opened_at AS case_opened_at,
           CASE WHEN s.status = 'FAILED' THEN s.updated_at END AS failure_at,
           CASE s.status WHEN 'FAILED' THEN 'open' WHEN 'CREATED' THEN 'pending'
             WHEN 'CANCELLED' THEN 'closed' ELSE 'recovered' END AS case_state
         FROM shipments s JOIN tenants t ON t.id = s.tenant_id
         LEFT JOIN exception_cases ec ON ec.shipment_id = s.id
         WHERE (s.status = 'FAILED' OR ($4::text = 'mine' AND ec.owner_sub = $5) OR ($4 = 'tracked' AND ec.id IS NOT NULL)
           OR ($6::boolean AND s.status = 'CREATED' AND ec.id IS NOT NULL))
           AND ($1::text IS NULL OR $1 = 'shipment')
         UNION ALL
         SELECT 'webhook', o.id::text, t.name, o.payload->'data'->>'shipment_id',
           o.payload->'data'->>'external_ref', o.event_type, o.attempt_count, COALESCE(o.last_error, ec.initial_error),
           o.last_attempt_at, o.created_at, (o.status = 'DEAD'),
           ec.id, ec.owner_sub, ec.owner_name, ec.opened_at,
           CASE WHEN o.status = 'DEAD' THEN COALESCE(o.last_attempt_at, o.created_at) END,
           CASE WHEN o.status = 'DEAD' THEN 'open' WHEN o.status = 'PENDING' THEN 'pending'
             WHEN o.last_error IS NOT NULL THEN 'closed' ELSE 'recovered' END
         FROM outbox_events o JOIN tenants t ON t.id = o.tenant_id
         LEFT JOIN exception_cases ec ON ec.outbox_event_id = o.id
         WHERE (o.status = 'DEAD' OR ($4 = 'mine' AND ec.owner_sub = $5) OR ($4 = 'tracked' AND ec.id IS NOT NULL)
           OR ($6::boolean AND o.status = 'PENDING' AND ec.id IS NOT NULL))
           AND ($1::text IS NULL OR $1 = 'webhook')
         UNION ALL
         SELECT 'label', s.id::text, t.name, s.id::text, s.external_ref, s.carrier_code,
           s.label_attempt_count, s.label_error, s.label_failed_at, s.created_at, TRUE,
           NULL::bigint, NULL::text, NULL::text, NULL::timestamptz, NULL::timestamptz, NULL::text
         FROM shipments s JOIN tenants t ON t.id = s.tenant_id
         WHERE s.label_failed_at IS NOT NULL AND s.label_url IS NULL AND s.status NOT IN ('CANCELLED', 'FAILED')
           AND ($1::text IS NULL OR $1 = 'label')
         UNION ALL
         SELECT 'callback', c.id::text, t.name, c.shipment_id::text, s.external_ref, c.carrier_code,
           c.attempt_count, c.error, c.last_attempt_at, c.received_at,
           (c.kind = 'TRACKING' AND c.verified IS TRUE AND c.processed_at IS NULL AND c.last_attempt_at IS NOT NULL),
           NULL::bigint, NULL::text, NULL::text, NULL::timestamptz, NULL::timestamptz, NULL::text
         FROM carrier_callbacks c
         LEFT JOIN shipments s ON s.id = c.shipment_id
         LEFT JOIN carrier_accounts a ON a.id = c.carrier_account_id
         LEFT JOIN tenants t ON t.id = COALESCE(s.tenant_id, a.tenant_id)
         WHERE c.error IS NOT NULL
           AND (c.verified IS FALSE OR c.processed_at IS NOT NULL OR c.last_attempt_at IS NOT NULL)
           AND ($1::text IS NULL OR $1 = 'callback')
       ) exceptions
       LEFT JOIN LATERAL (
         SELECT GREATEST(
           (SELECT max(a.created_at) FROM exception_case_activity a WHERE a.case_id = exceptions.case_id),
           (SELECT max(a.created_at) FROM audit_logs a
            WHERE a.action = 'shipment.retry'
              AND a.target_id = CASE WHEN exceptions.kind = 'shipment' THEN exceptions.id::uuid END
              AND a.created_at >= exceptions.case_opened_at),
           (SELECT max(a.created_at) FROM audit_logs a
            WHERE a.action = 'outbox.redeliver' AND exceptions.kind = 'webhook'
              AND a.detail->>'event_id' = exceptions.id AND a.created_at >= exceptions.case_opened_at)
         ) AS at
       ) follow_up ON exceptions.case_id IS NOT NULL
       CROSS JOIN LATERAL (
         SELECT GREATEST(exceptions.failure_at, exceptions.case_opened_at, follow_up.at) AS since
       ) attention
       CROSS JOIN LATERAL (
         SELECT COALESCE(case_state IN ('open', 'pending') AND attention.since <= now() - make_interval(hours => $7), FALSE) AS is_overdue
       ) deadline
       WHERE ($4 IS NULL
          OR ($4 = 'unassigned' AND (case_state = 'open' OR ($6 AND case_state = 'pending')) AND owner_sub IS NULL)
          OR ($4 = 'mine' AND owner_sub = $5) OR ($4 = 'tracked' AND case_id IS NOT NULL))
         AND (NOT $6 OR deadline.is_overdue)
       ORDER BY CASE WHEN $6 THEN attention.since END, COALESCE(last_attempt_at, created_at) DESC, kind, id
       LIMIT $2 OFFSET $3`,
      [kind ?? null, limit + 1, offset, assignment ?? null, req.admin!.sub, Boolean(overdue), overdueHours],
    );
    return {
      data: r.rows.slice(0, limit).map((row) => iso(row, ['last_attempt_at', 'created_at', 'last_follow_up_at', 'attention_since'])),
      has_more: r.rows.length > limit,
      overdue_hours: overdueHours,
    };
  });

  app.post('/exceptions/batch-retry', async (req) => {
    const { mode, items } = parseOrThrow(
      z.object({ mode: z.enum(['preview', 'queue']), items: z.array(exceptionTarget).min(1).max(30) }),
      req.body,
    );
    const unique = [...new Map(items.map((item) => [`${item.kind}:${item.id}`, item])).values()];
    if (mode === 'preview') {
      const { rows } = await db().query<{ kind: string; id: string; eligible: boolean }>(
        `SELECT 'shipment' AS kind, id::text, status = 'FAILED' AS eligible FROM shipments WHERE id = ANY($1::uuid[])
         UNION ALL
         SELECT 'webhook', id::text, status = 'DEAD' FROM outbox_events WHERE id = ANY($2::bigint[])`,
        [unique.filter((item) => item.kind === 'shipment').map((item) => item.id),
          unique.filter((item) => item.kind === 'webhook').map((item) => item.id)],
      );
      const matched = new Map(rows.map((row) => [`${row.kind}:${row.id}`, row.eligible]));
      return {
        data: unique.map((item) => {
          const eligible = matched.get(`${item.kind}:${item.id}`);
          return { ...item, result: eligible ? 'eligible' : 'skipped',
            reason: eligible ? null : eligible === undefined ? '找不到來源紀錄' : '目前狀態不符合重試條件' };
        }),
      };
    }

    const actor = actorOf(req);
    const data = [];
    for (const item of unique) {
      try {
        if (item.kind === 'shipment') await retryShipment(item.id, actor, true);
        else await redeliverWebhook(item.id, actor.id, true);
        data.push({ ...item, result: 'queued', reason: null });
      } catch (error) {
        if (error instanceof HttpError && [404, 409].includes(error.statusCode)) {
          data.push({ ...item, result: 'skipped', reason: error.message });
        } else {
          req.log.error({ err: error, ...item }, 'batch exception retry failed');
          data.push({ ...item, result: 'error', reason: '無法確認排程結果，請重新整理確認狀態' });
        }
      }
    }
    return { data };
  });

  // ---------------- shipments ----------------

  app.get('/shipments', async (req) => {
    const q = parseOrThrow(
      z.object({
        tenant_id: z.string().uuid().optional(),
        status: z.string().optional(),
        carrier_code: z.string().optional(),
        q: z.string().max(100).optional(),
        cursor: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(30),
      }),
      req.query,
    );
    const statuses = q.status?.split(',').filter((s) => (SHIPMENT_STATUSES as readonly string[]).includes(s));
    const { rows, nextCursor } = await listShipments({
      tenantId: q.tenant_id,
      status: statuses,
      carrierCode: q.carrier_code,
      q: q.q?.trim() || undefined,
      cursor: q.cursor,
      limit: q.limit,
    });
    return { data: rows.map(serializeShipment), next_cursor: nextCursor };
  });

  app.post('/shipments/route-planning/export', async (req, reply) => {
    const { shipment_ids } = parseOrThrow(
      z.object({ shipment_ids: z.array(z.string().uuid().transform((id) => id.toLowerCase())).min(1).max(500) }),
      req.body,
    );
    const ids = [...new Set(shipment_ids)];
    const { rows } = await db().query<{
      shipment_id: string;
      service_type: string;
      status: string;
      weight_g: number | null;
      preferred_time_slot: string | null;
    }>(
      `SELECT s.id AS shipment_id, s.service_type, s.status, p.weight_g, s.preferred_time_slot
       FROM unnest($1::uuid[]) WITH ORDINALITY AS selection(id, position)
       JOIN shipments s ON s.id = selection.id
       LEFT JOIN LATERAL (
         SELECT CASE WHEN count(*) = count(weight_g) THEN sum(weight_g)::float8 END AS weight_g
         FROM packages WHERE shipment_id = s.id
       ) p ON true
       ORDER BY selection.position`,
      [ids],
    );
    const found = new Set(rows.map((row) => row.shipment_id));
    return reply.header('cache-control', 'no-store').send({
      version: 1,
      shipments: rows.map((row) => ({
        ...row,
        missing_fields: [
          ...(row.weight_g === null ? ['weight_g'] : []),
          ...(!row.preferred_time_slot?.trim() ? ['preferred_time_slot'] : []),
        ],
      })),
      missing_shipment_ids: ids.filter((id) => !found.has(id)),
    });
  });

  app.get<{ Params: { id: string } }>('/shipments/:id', async (req) => {
    const s = await getShipment(req.params.id);
    if (!s) throw notFound('shipment');
    const [events, outbox, audits, callbacks, pkg] = await Promise.all([
      listTrackingEvents(s.id),
      db().query<OutboxRow>(
        `SELECT * FROM outbox_events WHERE payload->'data'->>'shipment_id' = $1 ORDER BY id DESC LIMIT 50`,
        [s.id],
      ),
      db().query('SELECT * FROM audit_logs WHERE target_id = $1 ORDER BY id DESC LIMIT 50', [s.id]),
      db().query(
        'SELECT id, carrier_code, kind, verified, processed_at, error, received_at, body FROM carrier_callbacks WHERE shipment_id = $1 ORDER BY id DESC LIMIT 20',
        [s.id],
      ),
      getPackage(s.id),
    ]);
    const adapter = carriers().find(s.carrier_code);
    return {
      shipment: serializeShipment(s),
      tenant_id: s.tenant_id,
      idempotency_key: s.idempotency_key,
      carrier_payload: s.carrier_payload,
      package: pkg,
      draft_edit: { allowed: canEditShipmentDraft(s), revision: s.draft_revision },
      allowed_next: allowedNext(s.status),
      capabilities: adapter?.capabilities ?? null,
      tracking_events: events.map((e) => ({ ...serializeTrackingEvent(e), raw_payload: e.raw_payload })),
      outbox_events: outbox.rows.map((o) => ({
        ...iso(o, ['created_at', 'next_retry_at', 'sent_at']),
        envelope: webhookEnvelope(o),
      })),
      audit_logs: audits.rows.map((a) => iso(a, ['created_at'])),
      callbacks: callbacks.rows.map((c) => iso(c, ['received_at', 'processed_at'])),
      mock_status_codes: s.carrier_code === 'MOCK' ? MOCK_STATUS_CODES : null,
    };
  });

  /** 後台建立測試託運單（與上游 API 同一個流程） */
  app.post('/shipments', async (req, reply) => {
    const body = req.body as { tenant_id?: string; idempotency_key?: string } & Record<string, unknown>;
    const { tenant_id, idempotency_key, ...payload } = body ?? {};
    if (!tenant_id) throw badRequest('tenant_id required');
    const { shipment, replayed } = await createShipment(
      tenant_id,
      idempotency_key || `admin-${randomToken(12)}`,
      payload,
      actorOf(req),
    );
    return reply.code(replayed ? 200 : 202).send(serializeShipment(shipment));
  });

  app.patch<{ Params: { id: string } }>('/shipments/:id/draft', async (req) => {
    const id = parseOrThrow(z.string().uuid(), req.params.id);
    const patch = parseOrThrow(editDraftSchema, req.body);
    const { shipment, weight_g } = await editShipmentDraft(id, patch, actorOf(req));
    return { shipment: serializeShipment(shipment), revision: shipment.draft_revision, weight_g };
  });

  app.post<{ Params: { id: string } }>('/shipments/:id/cancel', async (req) =>
    serializeShipment(await cancelShipment(req.params.id, actorOf(req))),
  );

  app.post<{ Params: { id: string } }>('/shipments/:id/retry', async (req) =>
    serializeShipment(await retryShipment(req.params.id, actorOf(req))),
  );

  /** 重新取號／重新抓標籤 */
  app.post<{ Params: { id: string } }>('/shipments/:id/refetch-label', async (req) => {
    const s = await getShipment(req.params.id);
    if (!s) throw notFound('shipment');
    if (!s.tracking_number && !s.carrier_shipment_id) throw new HttpError(409, 'not_submitted', '尚未取得託運單號');
    await enqueueFetchLabelForce(s.id);
    await audit(db(), { tenant_id: s.tenant_id, actor: actorOf(req).id, action: 'shipment.refetch_label', target_id: s.id });
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>('/shipments/:id/label', async (req, reply) => {
    const s = await getShipment(req.params.id);
    if (!s) throw notFound('shipment');
    return reply.header('cache-control', 'no-store').redirect(await labelSignedUrl(s), 302);
  });

  /** 模擬物流商回調（只限 MOCK）：走完整的回調入口 → 驗簽 → 佇列 → 狀態機 */
  app.post<{ Params: { id: string }; Body: { status_code?: string; description?: string } }>(
    '/shipments/:id/simulate',
    async (req) => {
      if (!config().mockCarrierEnabled) throw new HttpError(404, 'not_found', 'mock carrier disabled');
      const s = await getShipment(req.params.id);
      if (!s) throw notFound('shipment');
      if (s.carrier_code !== 'MOCK') throw badRequest('只有 MOCK 物流商可以模擬');
      if (!s.tracking_number) throw new HttpError(409, 'not_submitted', '尚未取號');
      const code = req.body?.status_code ?? '';
      if (!MOCK_STATUS_CODES[code]) throw badRequest('未知的模擬狀態碼', { allowed: Object.keys(MOCK_STATUS_CODES) });
      const account = await getCarrierAccount(s.carrier_account_id);
      if (!account?.credentials.callbackSecret) throw new HttpError(500, 'misconfigured', 'MOCK 帳號缺少 callbackSecret');
      const { body, signature } = buildMockCallback(account.credentials.callbackSecret, {
        tracking_number: s.tracking_number,
        status_code: code,
        description: req.body?.description,
        location: '模擬轉運中心',
        occurred_at: new Date().toISOString(),
      });
      const ack = await receiveCallback('MOCK', account.id, {
        headers: { 'content-type': 'application/json', 'x-mock-signature': signature, 'user-agent': 'admin-simulator' },
        query: {},
        contentType: 'application/json',
        body,
      });
      return { ack };
    },
  );

  app.post('/labels/batch', async (req, reply) => {
    const body = parseOrThrow(z.object({ shipment_ids: z.array(z.string().uuid()).min(1).max(100) }), req.body);
    const r = await db().query('SELECT * FROM shipments WHERE id = ANY($1)', [body.shipment_ids]);
    const byId = new Map(r.rows.map((s) => [s.id, s]));
    const list = body.shipment_ids.map((id) => byId.get(id)).filter(Boolean);
    const { pdf, skipped } = await mergeLabels(list);
    return reply
      .header('content-type', 'application/pdf')
      .header('x-labels-skipped', JSON.stringify(skipped))
      .send(Buffer.from(pdf));
  });

  // ---------------- outbox / callbacks ----------------

  app.get<{ Querystring: { status?: string; limit?: string } }>('/outbox', async (req) => {
    const status = ['PENDING', 'SENT', 'DEAD'].includes(req.query.status ?? '') ? req.query.status : null;
    const r = await db().query<OutboxRow>(
      'SELECT * FROM outbox_events WHERE ($1::text IS NULL OR status = $1) ORDER BY id DESC LIMIT 100',
      [status],
    );
    return { data: r.rows.map((o) => ({ ...iso(o, ['created_at', 'next_retry_at', 'sent_at']), envelope: webhookEnvelope(o) })) };
  });

  app.get<{ Params: { id: string } }>('/outbox/:id/deliveries', async (req) => {
    const { id } = req.params;
    if (!validBigintId(id)) throw notFound('event');
    const { before } = parseOrThrow(z.object({ before: z.string().refine(validBigintId).optional() }), req.query);
    if (!(await db().query('SELECT 1 FROM outbox_events WHERE id = $1', [id])).rowCount) throw notFound('event');
    const { rows } = await db().query(
      `SELECT id, started_at, duration_ms, http_status, outcome, error_code
       FROM webhook_deliveries
       WHERE event_id = $1 AND ($2::bigint IS NULL OR id < $2)
       ORDER BY id DESC LIMIT 21`,
      [id, before ?? null],
    );
    return {
      data: rows.slice(0, 20).map((row) => iso(row, ['started_at'])),
      next_cursor: rows.length > 20 ? rows[19].id : null,
    };
  });

  /** 手動重送 webhook（DEAD 或 SENT 都可） */
  app.post<{ Params: { id: string } }>('/outbox/:id/redeliver', async (req) => {
    if (!validBigintId(req.params.id)) throw notFound('event');
    const { only_dead } = parseOrThrow(z.object({ only_dead: z.literal('true').optional() }), req.query);
    await redeliverWebhook(req.params.id, actorOf(req).id, only_dead === 'true');
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/callbacks/:id/retry', async (req) => {
    const { id } = req.params;
    if (!validBigintId(id)) throw notFound('callback');
    const r = await db().query<{ tenant_id: string | null; can_retry: boolean }>(
      `SELECT a.tenant_id,
         (c.kind = 'TRACKING' AND c.verified IS TRUE AND c.processed_at IS NULL
           AND c.error IS NOT NULL AND c.last_attempt_at IS NOT NULL) AS can_retry
       FROM carrier_callbacks c LEFT JOIN carrier_accounts a ON a.id = c.carrier_account_id
       WHERE c.id = $1`,
      [id],
    );
    const callback = r.rows[0];
    if (!callback) throw notFound('callback');
    if (!callback.can_retry) throw new HttpError(409, 'callback_not_retryable', '此回調無法重新處理');
    if (!(await requeueCallback(id))) {
      throw new HttpError(409, 'callback_already_queued', '此回調已排程或處理完畢');
    }
    await audit(db(), {
      tenant_id: callback.tenant_id, actor: actorOf(req).id, action: 'callback.retry', detail: { callback_id: id },
    });
    return { ok: true };
  });

  app.get<{ Querystring: { errors?: string; id?: string } }>('/callbacks', async (req) => {
    const { errors, id } = req.query;
    if (id !== undefined && !validBigintId(id)) throw notFound('callback');
    const r = await db().query(
      `SELECT id, carrier_code, kind, carrier_account_id, shipment_id, verified, processed_at, error, received_at, body
       FROM carrier_callbacks WHERE ($1::boolean IS FALSE OR error IS NOT NULL) AND ($2::bigint IS NULL OR id = $2)
       ORDER BY id DESC LIMIT 100`,
      [errors === 'true', id ?? null],
    );
    return { data: r.rows.map((c) => iso(c, ['received_at', 'processed_at'])) };
  });

  // ---------------- tenants / api keys ----------------

  app.post<{ Params: { id: string } }>('/tenants/:id/webhook-test', async (req) => {
    const id = parseOrThrow(z.string().uuid(), req.params.id);
    const tenant = await getTenant(id);
    if (!tenant) throw notFound('tenant');
    if (!tenant.webhook_url) throw new HttpError(409, 'webhook_not_configured', '請先儲存 Webhook 網址');
    if (!/^https?:\/\//i.test(tenant.webhook_url)) throw badRequest('Webhook 測試只支援 HTTP 或 HTTPS 網址');
    if (!(await redis().set(`webhook-test:${tenant.id}`, '1', 'EX', 30, 'NX'))) {
      throw new HttpError(429, 'webhook_test_rate_limited', '同一租戶請間隔 30 秒再測試');
    }
    const envelope = {
      id: `evt_test_${randomUUID()}`,
      type: 'webhook.test',
      created_at: toTaipeiIso(new Date()),
      data: { test: true },
    };
    const delivery = await deliverWebhook(tenant.webhook_url, tenant.webhook_secret, envelope);
    const result = {
      event_id: envelope.id,
      delivered: delivery.errorCode === null,
      started_at: toTaipeiIso(delivery.startedAt),
      duration_ms: delivery.durationMs,
      http_status: delivery.httpStatus,
      error_code: delivery.errorCode,
    };
    await audit(db(), { tenant_id: tenant.id, actor: actorOf(req).id, action: 'tenant.webhook_test', target_id: tenant.id, detail: result });
    return result;
  });

  const tenantBody = z.object({
    name: z.string().trim().min(1).max(100),
    webhook_url: z.string().url().nullable().optional(),
    store_map_return_origins: z
      .array(z.string().url().transform((u) => new URL(u).origin))
      .max(20)
      .optional(),
  });

  app.get('/tenants', async () => ({ data: (await listTenants()).map(tenantOut) }));

  app.post('/tenants', async (req, reply) => {
    const body = parseOrThrow(tenantBody, req.body);
    const t = await createTenant(body);
    await audit(db(), { tenant_id: t.id, actor: actorOf(req).id, action: 'tenant.create', target_id: t.id });
    // 建立時完整顯示一次 webhook secret
    return reply.code(201).send({ ...tenantOut(t), webhook_secret: t.webhook_secret });
  });

  app.patch<{ Params: { id: string } }>('/tenants/:id', async (req) => {
    const body = parseOrThrow(tenantBody.partial().extend({ rotate_secret: z.boolean().optional() }), req.body);
    const t = await updateTenant(req.params.id, body);
    if (!t) throw notFound('tenant');
    await audit(db(), { tenant_id: t.id, actor: actorOf(req).id, action: 'tenant.update', target_id: t.id, detail: { ...body } });
    return body.rotate_secret ? { ...tenantOut(t), webhook_secret: t.webhook_secret } : tenantOut(t);
  });

  app.get<{ Params: { id: string } }>('/tenants/:id/api-keys', async (req) => ({
    data: (await listApiKeys(req.params.id)).map((k) => iso(k, ['created_at', 'revoked_at', 'last_used_at'])),
  }));

  app.post<{ Params: { id: string }; Body: { label?: string } }>('/tenants/:id/api-keys', async (req, reply) => {
    const { key, row } = await createApiKey(req.params.id, req.body?.label?.slice(0, 100) ?? null);
    await audit(db(), { tenant_id: req.params.id, actor: actorOf(req).id, action: 'api_key.create', target_id: row.id });
    return reply.code(201).send({ ...iso(row, ['created_at']), key });
  });

  app.delete<{ Params: { id: string; keyId: string } }>('/tenants/:id/api-keys/:keyId', async (req) => {
    if (!(await revokeApiKey(req.params.id, req.params.keyId))) throw notFound('api key');
    await audit(db(), { tenant_id: req.params.id, actor: actorOf(req).id, action: 'api_key.revoke', target_id: req.params.keyId });
    return { ok: true };
  });

  // ---------------- carriers / accounts ----------------

  app.get('/carriers', async () => ({ data: carrierList() }));

  app.get<{ Querystring: { tenant_id?: string } }>('/carrier-accounts', async (req) => ({
    data: (await listCarrierAccounts(req.query.tenant_id || undefined)).map((a) => iso(a, ['created_at', 'intake_paused_at'])),
  }));

  app.patch<{ Params: { id: string } }>('/carrier-accounts/:id/intake', async (req) => {
    const id = parseOrThrow(z.string().uuid(), req.params.id);
    const { accepting_new_shipments } = parseOrThrow(z.object({ accepting_new_shipments: z.boolean() }), req.body);
    const paused = await tx(async (client) => {
      const { rows: [account] } = await client.query<{ tenant_id: string; intake_paused_at: Date | null }>(
        'SELECT tenant_id, intake_paused_at FROM carrier_accounts WHERE id = $1 FOR NO KEY UPDATE',
        [id],
      );
      if (!account) throw notFound('carrier account');
      if (accepting_new_shipments === (account.intake_paused_at === null)) return account.intake_paused_at;
      const { rows: [updated] } = await client.query<{ intake_paused_at: Date | null }>(
        `UPDATE carrier_accounts SET intake_paused_at = CASE WHEN $2::boolean THEN NULL ELSE clock_timestamp() END
         WHERE id = $1 RETURNING intake_paused_at`,
        [id, accepting_new_shipments],
      );
      await audit(client, {
        tenant_id: account.tenant_id,
        actor: actorOf(req).id,
        action: accepting_new_shipments ? 'carrier_account.intake_resumed' : 'carrier_account.intake_paused',
        target_id: id,
      });
      return updated!.intake_paused_at;
    });
    return { id, intake_paused_at: toTaipeiIso(paused) };
  });

  app.post('/carrier-accounts', async (req, reply) => {
    const body = parseOrThrow(
      z.object({
        tenant_id: z.string().uuid(),
        carrier_code: z.string().min(1),
        name: z.string().trim().min(1).max(100),
        credentials: z.record(z.string()),
        is_sandbox: z.boolean().default(true),
        is_default: z.boolean().default(false),
        sender_info: z.object({
          name: z.string().min(1),
          phone: z.string().min(8),
          zip: z.string().optional(),
          address: z.string().optional(),
          email: z.string().email().optional(),
        }),
      }),
      req.body,
    );
    if (!carriers().find(body.carrier_code)) throw badRequest(`未啟用的物流商 ${body.carrier_code}`);
    if (!config().isProduction && !body.is_sandbox)
      throw new HttpError(422, 'production_account_forbidden', '非正式環境不可新增正式帳號');
    const credentials = { ...body.credentials };
    if (body.carrier_code === 'MOCK' && !credentials.callbackSecret) credentials.callbackSecret = randomToken(24);
    const id = await tx(async (c) => {
      const newId = await createCarrierAccount({ ...body, carrier_code: body.carrier_code.toUpperCase(), credentials }, c);
      await audit(c, { tenant_id: body.tenant_id, actor: actorOf(req).id, action: 'carrier_account.create', target_id: newId });
      return newId;
    });
    return reply.code(201).send({ id });
  });

  /** 後台測試選店：導回後台頁面 */
  app.post('/cvs/store-map', async (req) => {
    const body = parseOrThrow(
      z.object({ tenant_id: z.string().uuid(), carrier_account_id: z.string().uuid(), sub_type: z.string().min(1), return_path: z.string().startsWith('/') }),
      req.body,
    );
    const webOrigin = new URL(config().ADMIN_WEB_URL).origin;
    return createStoreMapSession({
      tenantId: body.tenant_id,
      carrierAccountId: body.carrier_account_id,
      subType: body.sub_type,
      returnUrl: new URL(body.return_path, webOrigin).toString(),
      extraAllowedOrigins: [webOrigin],
    });
  });
}
