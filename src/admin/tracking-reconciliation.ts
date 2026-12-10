import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseOrThrow } from '../api/v1/routes.js';
import { carriers } from '../carriers/carrier.registry.js';
import { config } from '../config.js';
import { checkTransition } from '../domain/shipment/state-machine.js';
import { assertAccountAllowed } from '../domain/shipment/shipment.service.js';
import { db } from '../infra/db/pool.js';
import { getCarrierAccount, getShipment } from '../infra/db/repositories.js';
import { enqueuePoll } from '../infra/queue/queues.js';
import { HttpError, notFound } from '../lib/errors.js';
import { toTaipeiIso } from '../lib/time.js';
import { POLLABLE } from '../workers/poll-tracking.js';

async function trackingContext(id: string) {
  const shipment = await getShipment(id);
  if (!shipment) throw notFound('shipment');
  const adapter = carriers().find(shipment.carrier_code);
  if (!POLLABLE.includes(shipment.status) || !adapter?.capabilities.trackingPolling ||
      (!shipment.tracking_number && !shipment.carrier_shipment_id)) {
    throw new HttpError(409, 'tracking_unavailable', '這筆託運單目前無法查詢物流商狀態');
  }
  const account = await getCarrierAccount(shipment.carrier_account_id);
  if (!account) throw notFound('carrier account');
  assertAccountAllowed(account);
  return { shipment, adapter, account };
}

export function registerTrackingReconciliation(app: FastifyInstance) {
  app.get('/tracking-reconciliation', async (req) => {
    const { offset } = parseOrThrow(
      z.object({ offset: z.coerce.number().int().min(0).max(2147483647).default(0) }),
      req.query,
    );
    const supported = carriers().list().filter((adapter) => adapter.capabilities.trackingPolling).map((adapter) => adapter.code);
    const staleHours = config().POLL_TRACKING_STALE_HOURS;
    const { rows } = await db().query(
      `SELECT s.id, s.external_ref, s.status, s.carrier_code, t.name AS tenant_name,
         COALESCE(last_event.occurred_at, s.updated_at) AS last_progress_at
       FROM shipments s JOIN tenants t ON t.id = s.tenant_id
       LEFT JOIN LATERAL (
         SELECT max(occurred_at) AS occurred_at FROM tracking_events WHERE shipment_id = s.id AND applied
       ) last_event ON true
       WHERE s.status = ANY($1) AND s.carrier_code = ANY($2)
         AND (s.tracking_number IS NOT NULL OR s.carrier_shipment_id IS NOT NULL)
         AND COALESCE(last_event.occurred_at, s.updated_at) < now() - make_interval(hours => $3)
       ORDER BY last_progress_at, s.id LIMIT 31 OFFSET $4`,
      [POLLABLE, supported, staleHours, offset],
    );
    return { stale_hours: staleHours, data: rows.slice(0, 30), has_more: rows.length > 30 };
  });

  app.post<{ Params: { id: string } }>('/tracking-reconciliation/:id/compare', async (req) => {
    const id = parseOrThrow(z.string().uuid(), req.params.id);
    const { shipment, adapter, account } = await trackingContext(id);
    const events = await adapter.queryTracking(shipment, account).catch((error) => {
      req.log.warn({ err: error, shipment_id: id }, 'tracking comparison failed');
      throw new HttpError(502, 'tracking_query_failed', '物流商狀態查詢失敗');
    });
    const latest = [...events].sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime())[0];
    const { rows: [current] } = await db().query<{ status: typeof shipment.status; occurred_at: Date | null }>(
      `SELECT s.status, max(e.occurred_at) AS occurred_at FROM shipments s
       LEFT JOIN tracking_events e ON e.shipment_id = s.id AND e.applied
       WHERE s.id = $1 GROUP BY s.id`,
      [id],
    );
    if (!current) throw notFound('shipment');
    const comparable = latest?.status != null;
    const canSync = comparable &&
      (!current.occurred_at || latest.occurredAt >= current.occurred_at) &&
      checkTransition(current.status, latest.status!, shipment.service_type).ok;
    return {
      current_status: current.status,
      carrier_status: latest?.status ?? null,
      carrier_code: latest?.rawStatus ?? null,
      occurred_at: toTaipeiIso(latest?.occurredAt ?? null),
      result: !comparable ? 'unknown' : latest.status === current.status ? 'match' : canSync ? 'advance' : 'review',
      can_sync: canSync,
    };
  });

  app.post<{ Params: { id: string } }>('/tracking-reconciliation/:id/sync', async (req) => {
    const id = parseOrThrow(z.string().uuid(), req.params.id);
    await trackingContext(id);
    await enqueuePoll(id, `manual-${Math.floor(Date.now() / 60_000)}`);
    return { ok: true };
  });
}
