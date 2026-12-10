import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parseOrThrow } from '../api/v1/routes.js';
import type { Actor } from '../domain/shipment/shipment.service.js';
import { db, tx } from '../infra/db/pool.js';
import { audit } from '../infra/db/repositories.js';
import { HttpError, notFound } from '../lib/errors.js';
import { toTaipeiIso } from '../lib/time.js';

const PAGE_SIZE = 30;
const filters = z.object({
  state: z.enum(['returning', 'pending', 'received']).optional(),
  tenant_id: z.string().uuid().optional(),
  q: z.string().trim().max(100).optional(),
  offset: z.coerce.number().int().min(0).max(2147483647).default(0),
});

interface Receipt {
  shipment_id: string;
  received_at: Date;
  received_by: string;
  note: string | null;
}

const serializeReceipt = (receipt: Receipt) => ({
  ...receipt,
  received_at: toTaipeiIso(receipt.received_at),
});

export function registerReturnReceipts(app: FastifyInstance, actorOf: (req: FastifyRequest) => Actor) {
  app.get('/returns', async (req) => {
    const query = parseOrThrow(filters, req.query);
    const { rows } = await db().query<{
      id: string;
      external_ref: string;
      tracking_number: string | null;
      tenant_name: string;
      carrier_code: string;
      carrier_status: 'RETURNING' | 'RETURNED';
      carrier_updated_at: Date;
      received_at: Date | null;
      received_by: string | null;
      note: string | null;
    }>(
      `SELECT s.id, s.external_ref, s.tracking_number, t.name AS tenant_name,
         s.carrier_code, s.status AS carrier_status,
         COALESCE(event.occurred_at, s.updated_at) AS carrier_updated_at,
         r.received_at, r.received_by, r.note
       FROM shipments s
       JOIN tenants t ON t.id = s.tenant_id
       LEFT JOIN return_receipts r ON r.shipment_id = s.id
       LEFT JOIN LATERAL (
         SELECT occurred_at FROM tracking_events
         WHERE shipment_id = s.id AND status = s.status AND applied
         ORDER BY occurred_at DESC, id DESC LIMIT 1
       ) event ON true
       WHERE s.status IN ('RETURNING', 'RETURNED')
         AND ($1::text IS NULL OR ($1 = 'returning' AND s.status = 'RETURNING')
           OR ($1 = 'pending' AND s.status = 'RETURNED' AND r.shipment_id IS NULL)
           OR ($1 = 'received' AND r.shipment_id IS NOT NULL))
         AND ($2::uuid IS NULL OR s.tenant_id = $2)
         AND ($3::text IS NULL OR s.id::text = $3
           OR strpos(lower(s.external_ref), lower($3)) > 0 OR strpos(lower(s.tracking_number), lower($3)) > 0)
       ORDER BY s.updated_at DESC, s.id DESC
       LIMIT $4 OFFSET $5`,
      [query.state ?? null, query.tenant_id ?? null, query.q || null, PAGE_SIZE + 1, query.offset],
    );
    return {
      data: rows.slice(0, PAGE_SIZE).map((row) => ({
        ...row,
        carrier_updated_at: toTaipeiIso(row.carrier_updated_at),
        received_at: toTaipeiIso(row.received_at),
      })),
      has_more: rows.length > PAGE_SIZE,
    };
  });

  app.post<{ Params: { id: string } }>('/returns/:id/receive', async (req, reply) => {
    const id = parseOrThrow(z.string().uuid(), req.params.id);
    const { note } = parseOrThrow(z.object({ note: z.string().trim().max(1000).optional() }), req.body ?? {});
    const actor = actorOf(req);
    const receivedBy = req.admin?.name || req.admin?.email || actor.id;

    const result = await tx(async (client) => {
      const { rows: [shipment] } = await client.query<{ status: string; tenant_id: string }>(
        'SELECT status, tenant_id FROM shipments WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (!shipment) throw notFound('shipment');
      if (shipment.status !== 'RETURNED') {
        throw new HttpError(409, 'return_not_ready', '物流商尚未回報已退回');
      }

      const { rows: [receipt] } = await client.query<Receipt>(
        `INSERT INTO return_receipts (shipment_id, received_by, note)
         VALUES ($1, $2, $3) ON CONFLICT (shipment_id) DO NOTHING
         RETURNING shipment_id, received_at, received_by, note`,
        [id, receivedBy, note || null],
      );
      if (!receipt) {
        const { rows: [existing] } = await client.query<Receipt>(
          'SELECT shipment_id, received_at, received_by, note FROM return_receipts WHERE shipment_id = $1',
          [id],
        );
        return { receipt: serializeReceipt(existing!), replayed: true };
      }

      await audit(client, {
        tenant_id: shipment.tenant_id, actor: actor.id, action: 'shipment.return_received', target_id: id,
        detail: { received_at: toTaipeiIso(receipt.received_at) },
      });
      return { receipt: serializeReceipt(receipt), replayed: false };
    });
    return reply.code(result.replayed ? 200 : 201).send(result);
  });
}
