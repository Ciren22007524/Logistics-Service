import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseOrThrow } from '../api/v1/routes.js';
import { TERMINAL_STATUSES } from '../domain/shipment/state-machine.js';
import { db } from '../infra/db/pool.js';
import { badRequest } from '../lib/errors.js';

const DAY_MS = 86_400_000;
const MAX_DAYS = 90;

const filters = z.object({
  from: z.string().date(),
  to: z.string().date(),
  tenant_id: z.string().uuid().optional(),
  carrier_code: z.string().trim().min(1).max(40).optional(),
  submit_hours: z.coerce.number().int().min(1).max(720),
  delivery_hours: z.coerce.number().int().min(1).max(2160),
});

export function registerShippingPerformance(app: FastifyInstance) {
  app.get('/reports/shipping-performance', async (req) => {
    const q = parseOrThrow(filters, req.query);
    const days = (Date.parse(q.to) - Date.parse(q.from)) / DAY_MS + 1;
    if (days < 1 || days > MAX_DAYS) throw badRequest('報表日期範圍須為 1 至 90 天');
    const { rows } = await db().query(
      `WITH milestones AS (
         SELECT s.tenant_id, t.name AS tenant_name, s.carrier_code, s.status, s.created_at,
           submitted.at AS submitted_at, picked_up.at AS picked_up_at, s.delivered_at
         FROM shipments s JOIN tenants t ON t.id = s.tenant_id
         LEFT JOIN LATERAL (
           SELECT min(o.created_at) AS at FROM outbox_events o
           WHERE o.payload->'data'->>'shipment_id' = s.id::text AND o.event_type = 'shipment.status_changed'
             AND o.payload->'data'->>'status' IN ('LABEL_PENDING', 'READY_TO_SHIP')
             AND NULLIF(o.payload->'data'->>'tracking_number', '') IS NOT NULL
         ) submitted ON true
         LEFT JOIN LATERAL (
           SELECT min(e.occurred_at) AS at FROM tracking_events e
           WHERE e.shipment_id = s.id AND e.status = 'PICKED_UP' AND e.applied
         ) picked_up ON true
         WHERE s.created_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Taipei')
           AND s.created_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Taipei')
           AND ($3::uuid IS NULL OR s.tenant_id = $3)
           AND ($4::text IS NULL OR s.carrier_code = $4)
       ), durations AS (
         SELECT *,
           CASE WHEN submitted_at >= created_at THEN EXTRACT(EPOCH FROM submitted_at - created_at) END AS submit_seconds,
           CASE WHEN delivered_at >= picked_up_at THEN EXTRACT(EPOCH FROM delivered_at - picked_up_at) END AS delivery_seconds
         FROM milestones
       )
       SELECT tenant_id, tenant_name, carrier_code, count(*)::int AS shipments,
         avg(submit_seconds)::float8 AS submit_avg_seconds,
         count(submit_seconds)::int AS submit_complete,
         (count(*) FILTER (WHERE submit_seconds > $5::integer * 3600))::int AS submit_late,
         (count(*) FILTER (WHERE submit_seconds IS NULL))::int AS submit_missing,
         (count(*) FILTER (WHERE submitted_at IS NULL AND status = 'CREATED'
           AND now() - created_at > make_interval(hours => $5)))::int AS submit_open_late,
         avg(delivery_seconds)::float8 AS delivery_avg_seconds,
         count(delivery_seconds)::int AS delivery_complete,
         (count(*) FILTER (WHERE delivery_seconds > $6::integer * 3600))::int AS delivery_late,
         (count(*) FILTER (WHERE delivery_seconds IS NULL))::int AS delivery_missing,
         (count(*) FILTER (WHERE delivered_at IS NULL AND picked_up_at IS NOT NULL AND NOT (status = ANY($7))
           AND now() - picked_up_at > make_interval(hours => $6)))::int AS delivery_open_late
       FROM durations GROUP BY tenant_id, tenant_name, carrier_code
       ORDER BY tenant_name, tenant_id, carrier_code`,
      [q.from, q.to, q.tenant_id ?? null, q.carrier_code ?? null, q.submit_hours, q.delivery_hours, TERMINAL_STATUSES],
    );
    return { data: rows };
  });
}
