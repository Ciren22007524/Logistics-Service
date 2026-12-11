import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parseOrThrow } from '../api/v1/routes.js';
import type { Actor } from '../domain/shipment/shipment.service.js';
import { db, tx } from '../infra/db/pool.js';
import { audit } from '../infra/db/repositories.js';
import { HttpError, badRequest, notFound } from '../lib/errors.js';
import { toTaipeiIso } from '../lib/time.js';

const PAGE_SIZE = 30;
const pageQuery = z.object({ offset: z.coerce.number().int().min(0).max(2147483647).default(0) });
const idSchema = z.string().uuid().transform((id) => id.toLowerCase());
const operatorName = (req: FastifyRequest, actor: Actor) => req.admin?.name || req.admin?.email || actor.id;

interface Batch {
  id: string;
  tenant_name: string;
  account_name: string;
  carrier_code: string;
  created_by: string;
  created_at: Date;
}

const serializeBatch = <T extends Batch>(batch: T) => ({ ...batch, created_at: toTaipeiIso(batch.created_at) });

interface Candidate {
  id: string;
  tenant_id: string;
  carrier_account_id: string;
  external_ref: string;
  tracking_number: string | null;
  status: string;
}

interface Item {
  shipment_id: string;
  status: 'PENDING' | 'HANDED_OVER' | 'MISSING';
  checked_at: Date | null;
  checked_by: string | null;
}

export function registerHandoffBatches(app: FastifyInstance, actorOf: (req: FastifyRequest) => Actor) {
  app.get('/handoffs/candidates', async (req) => {
    const { offset, q } = parseOrThrow(pageQuery.extend({ q: z.string().trim().max(100).optional() }), req.query);
    const { rows } = await db().query(
      `SELECT s.id, s.external_ref, s.tracking_number, s.carrier_account_id,
         s.carrier_code, a.name AS account_name, t.name AS tenant_name
       FROM shipments s JOIN carrier_accounts a ON a.id = s.carrier_account_id
       JOIN tenants t ON t.id = s.tenant_id
       WHERE s.status = 'READY_TO_SHIP' AND NULLIF(s.tracking_number, '') IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM handoff_batch_items i WHERE i.shipment_id = s.id AND i.status <> 'MISSING'
         )
         AND ($1::text IS NULL OR strpos(lower(s.external_ref), lower($1)) > 0
           OR strpos(lower(s.tracking_number), lower($1)) > 0)
       ORDER BY s.created_at DESC, s.id DESC LIMIT $2 OFFSET $3`,
      [q || null, PAGE_SIZE + 1, offset],
    );
    return { data: rows.slice(0, PAGE_SIZE), has_more: rows.length > PAGE_SIZE };
  });

  app.get('/handoffs', async (req) => {
    const { offset } = parseOrThrow(pageQuery, req.query);
    const { rows } = await db().query<Batch & { total: number; pending: number; missing: number }>(
      `SELECT b.id, t.name AS tenant_name, a.name AS account_name, a.carrier_code,
         b.created_by, b.created_at, counts.total, counts.pending, counts.missing
       FROM handoff_batches b JOIN tenants t ON t.id = b.tenant_id
       JOIN carrier_accounts a ON a.id = b.carrier_account_id
       JOIN LATERAL (
         SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'PENDING')::int AS pending,
           count(*) FILTER (WHERE status = 'MISSING')::int AS missing
         FROM handoff_batch_items WHERE batch_id = b.id
       ) counts ON true
       ORDER BY b.created_at DESC, b.id DESC LIMIT $1 OFFSET $2`,
      [PAGE_SIZE + 1, offset],
    );
    return { data: rows.slice(0, PAGE_SIZE).map(serializeBatch), has_more: rows.length > PAGE_SIZE };
  });

  app.post('/handoffs', async (req, reply) => {
    const { shipment_ids } = parseOrThrow(z.object({ shipment_ids: z.array(idSchema).min(1).max(100) }), req.body);
    const ids = [...new Set(shipment_ids)];
    const actor = actorOf(req);
    const batchId = await tx(async (client) => {
      const { rows } = await client.query<Candidate>(
        `SELECT id, tenant_id, carrier_account_id, external_ref, tracking_number, status
         FROM shipments WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
        [ids],
      );
      if (rows.length !== ids.length) throw notFound('shipment');
      if (rows.some((shipment) => shipment.status !== 'READY_TO_SHIP' || !shipment.tracking_number)) {
        throw new HttpError(409, 'handoff_not_ready', '部分託運單已離開待交寄狀態或尚未取號，請重新整理');
      }
      const { tenant_id, carrier_account_id } = rows[0]!;
      if (rows.some((shipment) => shipment.tenant_id !== tenant_id || shipment.carrier_account_id !== carrier_account_id)) {
        throw badRequest('同一批須使用同一租戶與物流商帳號');
      }
      const enrolled = await client.query(
        "SELECT 1 FROM handoff_batch_items WHERE shipment_id = ANY($1::uuid[]) AND status <> 'MISSING' LIMIT 1",
        [ids],
      );
      if (enrolled.rowCount) throw new HttpError(409, 'handoff_already_enrolled', '部分託運單已在其他交接清單，請重新整理');
      const { rows: [batch] } = await client.query<{ id: string }>(
        'INSERT INTO handoff_batches (tenant_id, carrier_account_id, created_by) VALUES ($1, $2, $3) RETURNING id',
        [tenant_id, carrier_account_id, operatorName(req, actor)],
      );
      await client.query(
        `INSERT INTO handoff_batch_items (batch_id, shipment_id, position, external_ref, tracking_number)
         SELECT $1, s.id, selected.position::int, s.external_ref, s.tracking_number
         FROM unnest($2::uuid[]) WITH ORDINALITY AS selected(id, position) JOIN shipments s ON s.id = selected.id`,
        [batch!.id, ids],
      );
      await audit(client, {
        tenant_id, actor: actor.id, action: 'handoff.created', target_id: batch!.id, detail: { shipment_count: ids.length },
      });
      return batch!.id;
    });
    return reply.code(201).send({ id: batchId });
  });

  app.get<{ Params: { id: string } }>('/handoffs/:id', async (req) => {
    const id = parseOrThrow(idSchema, req.params.id);
    const { rows: [batch] } = await db().query<Batch>(
      `SELECT b.id, t.name AS tenant_name, a.name AS account_name, a.carrier_code, b.created_by, b.created_at
       FROM handoff_batches b JOIN tenants t ON t.id = b.tenant_id
       JOIN carrier_accounts a ON a.id = b.carrier_account_id WHERE b.id = $1`,
      [id],
    );
    if (!batch) throw notFound('handoff batch');
    const { rows } = await db().query<Item & { external_ref: string; tracking_number: string; carrier_status: string }>(
      `SELECT i.shipment_id, i.external_ref, i.tracking_number, i.status, i.checked_at, i.checked_by,
         s.status AS carrier_status FROM handoff_batch_items i JOIN shipments s ON s.id = i.shipment_id
       WHERE i.batch_id = $1 ORDER BY i.position`,
      [id],
    );
    return { ...serializeBatch(batch), items: rows.map((item) => ({ ...item, checked_at: toTaipeiIso(item.checked_at) })) };
  });

  app.patch<{ Params: { id: string; shipmentId: string } }>('/handoffs/:id/items/:shipmentId', async (req) => {
    const { id, shipmentId } = parseOrThrow(z.object({ id: idSchema, shipmentId: idSchema }), req.params);
    const { status } = parseOrThrow(z.object({ status: z.enum(['HANDED_OVER', 'MISSING']) }), req.body);
    const actor = actorOf(req);
    return tx(async (client) => {
      // 和編批使用相同列鎖，缺件項目要完成登記才能重新列入下一批。
      const { rows: [shipment] } = await client.query<{ tenant_id: string }>(
        'SELECT tenant_id FROM shipments WHERE id = $1 FOR UPDATE',
        [shipmentId],
      );
      if (!shipment) throw notFound('shipment');
      const { rows: [item] } = await client.query<Item>(
        'SELECT shipment_id, status, checked_at, checked_by FROM handoff_batch_items WHERE batch_id = $1 AND shipment_id = $2',
        [id, shipmentId],
      );
      if (!item) throw notFound('handoff item');
      if (item.status === status) return { ...item, checked_at: toTaipeiIso(item.checked_at), replayed: true };
      if (item.status !== 'PENDING') {
        throw new HttpError(409, 'handoff_item_already_checked', '此貨件已完成點交登記，請重新整理');
      }
      const { rows: [updated] } = await client.query<Item>(
        `UPDATE handoff_batch_items SET status = $3, checked_at = clock_timestamp(), checked_by = $4
         WHERE batch_id = $1 AND shipment_id = $2 RETURNING shipment_id, status, checked_at, checked_by`,
        [id, shipmentId, status, operatorName(req, actor)],
      );
      await audit(client, {
        tenant_id: shipment.tenant_id, actor: actor.id, target_id: shipmentId,
        action: status === 'HANDED_OVER' ? 'shipment.handoff_confirmed' : 'shipment.handoff_missing',
        detail: { batch_id: id },
      });
      return { ...updated!, checked_at: toTaipeiIso(updated!.checked_at), replayed: false };
    });
  });
}
