import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import type { Actor } from '../domain/shipment/shipment.service.js';
import type { ShipmentStatus } from '../domain/shipment/types.js';
import { randomToken, sha256 } from '../infra/crypto/secrets.js';
import { db, tx } from '../infra/db/pool.js';
import { audit } from '../infra/db/repositories.js';
import { HttpError, notFound } from '../lib/errors.js';
import { toTaipeiIso } from '../lib/time.js';
import { parseOrThrow } from './v1/routes.js';

const LIFETIME_DAYS = 7;
const adminPath = '/shipments/:id/tracking-link';
const idSchema = z.string().uuid();
const tokenBody = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

export function registerAdminTrackingLinks(app: FastifyInstance, actorOf: (req: FastifyRequest) => Actor) {
  app.get<{ Params: { id: string } }>(adminPath, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const id = parseOrThrow(idSchema, req.params.id);
    const { rows: [link] } = await db().query<{ expires_at: Date | null; active: boolean }>(
      `SELECT l.expires_at, COALESCE(l.expires_at > now(), FALSE) AS active
       FROM shipments s LEFT JOIN public_tracking_links l ON l.shipment_id = s.id WHERE s.id = $1`,
      [id],
    );
    if (!link) throw notFound('shipment');
    return { active: link.active, expires_at: toTaipeiIso(link.expires_at) };
  });

  app.post<{ Params: { id: string } }>(adminPath, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const id = parseOrThrow(idSchema, req.params.id);
    const token = randomToken();
    const url = new URL('/track', config().PUBLIC_BASE_URL);
    url.hash = token;

    const expires = await tx(async (client) => {
      const { rows: [shipment] } = await client.query<{ tenant_id: string }>(
        'SELECT tenant_id FROM shipments WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (!shipment) throw notFound('shipment');
      const { rows: [link] } = await client.query<{ expires_at: Date }>(
        `INSERT INTO public_tracking_links (shipment_id, token_hash, expires_at)
         VALUES ($1, $2, now() + make_interval(days => $3))
         ON CONFLICT (shipment_id) DO UPDATE SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at
         RETURNING expires_at`,
        [id, sha256(token), LIFETIME_DAYS],
      );
      await audit(client, {
        tenant_id: shipment.tenant_id, actor: actorOf(req).id, action: 'shipment.tracking_link_issued', target_id: id,
        detail: { expires_at: toTaipeiIso(link!.expires_at) },
      });
      return link!.expires_at;
    });

    return reply.code(201).send({ url: url.toString(), expires_at: toTaipeiIso(expires) });
  });

  app.delete<{ Params: { id: string } }>(adminPath, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const id = parseOrThrow(idSchema, req.params.id);
    await tx(async (client) => {
      const { rows: [shipment] } = await client.query<{ tenant_id: string }>(
        'SELECT tenant_id FROM shipments WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (!shipment) throw notFound('shipment');
      const deleted = await client.query('DELETE FROM public_tracking_links WHERE shipment_id = $1', [id]);
      if (deleted.rowCount) {
        await audit(client, {
          tenant_id: shipment.tenant_id, actor: actorOf(req).id, action: 'shipment.tracking_link_revoked', target_id: id,
        });
      }
    });
    return reply.code(204).send();
  });
}

export function registerPublicTracking(app: FastifyInstance) {
  app.post('/public/tracking', { bodyLimit: 512 }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const input = tokenBody.safeParse(req.body);
    const unavailable = () => new HttpError(404, 'tracking_link_unavailable', '追蹤連結無效、已到期或已撤銷');
    if (!input.success) throw unavailable();

    const { rows: [tracking] } = await db().query<{ status: ShipmentStatus; updated_at: Date }>(
      `SELECT s.status, COALESCE(event.created_at, s.updated_at) AS updated_at
       FROM public_tracking_links l JOIN shipments s ON s.id = l.shipment_id
       LEFT JOIN LATERAL (
         SELECT o.created_at FROM outbox_events o
         WHERE o.event_type = 'shipment.status_changed' AND o.payload->'data'->>'shipment_id' = s.id::text
           AND o.payload->'data'->>'status' = s.status
         ORDER BY o.id DESC LIMIT 1
       ) event ON true
       WHERE l.token_hash = $1 AND l.expires_at > now()`,
      [sha256(input.data.token)],
    );
    if (!tracking) throw unavailable();
    return { status: tracking.status, updated_at: toTaipeiIso(tracking.updated_at) };
  });
}
