import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseOrThrow } from '../api/v1/routes.js';
import { db, tx } from '../infra/db/pool.js';
import { conflict, notFound } from '../lib/errors.js';
import { toTaipeiIso } from '../lib/time.js';

export const validBigintId = (id: string) => /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;

export const exceptionTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('shipment'), id: z.string().uuid().transform((id) => id.toLowerCase()) }),
  z.object({ kind: z.literal('webhook'), id: z.string().refine(validBigintId) }),
]);
const caseAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('claim') }),
  z.object({ action: z.literal('release') }),
  z.object({ action: z.literal('note'), note: z.string().trim().min(1).max(2000) }),
]);
const SOURCES = {
  shipment: { table: 'shipments', column: 'shipment_id', status: 'FAILED' },
  webhook: { table: 'outbox_events', column: 'outbox_event_id', status: 'DEAD' },
} as const;

export function registerExceptionCases(app: FastifyInstance) {
  app.get('/exceptions/:kind/:id/activity', async (req) => {
    const { kind, id } = parseOrThrow(exceptionTarget, req.params);
    const { offset } = parseOrThrow(
      z.object({ offset: z.coerce.number().int().min(0).max(2147483647).default(0) }),
      req.query,
    );
    const source = SOURCES[kind];
    const result = await db().query<{ key: string; action: string; actor_name: string; note: string | null; created_at: Date }>(
      `WITH selected AS (
         SELECT id, opened_at, shipment_id, outbox_event_id FROM exception_cases WHERE ${source.column} = $1
       )
       SELECT * FROM (
         SELECT 'case-' || a.id AS key, a.action, a.actor_name, a.note, a.created_at
         FROM exception_case_activity a JOIN selected c ON c.id = a.case_id
         UNION ALL
         SELECT 'audit-' || a.id, 'retry', a.actor, NULL, a.created_at
         FROM audit_logs a JOIN selected c ON a.target_id = c.shipment_id
         WHERE a.action = 'shipment.retry' AND a.created_at >= c.opened_at
         UNION ALL
         SELECT 'audit-' || a.id, 'retry', a.actor, NULL, a.created_at
         FROM audit_logs a JOIN selected c ON a.detail->>'event_id' = c.outbox_event_id::text
         WHERE a.action = 'outbox.redeliver' AND a.created_at >= c.opened_at
       ) history ORDER BY created_at DESC, key DESC LIMIT 31 OFFSET $2`,
      [id, offset],
    );
    return {
      data: result.rows.slice(0, 30).map((row) => ({ ...row, created_at: toTaipeiIso(row.created_at) })),
      has_more: result.rows.length > 30,
    };
  });

  app.post('/exceptions/:kind/:id/activity', async (req) => {
    const { kind, id } = parseOrThrow(exceptionTarget, req.params);
    const change = parseOrThrow(caseAction, req.body);
    const admin = req.admin!;
    const actorName = admin.name || admin.email || admin.sub;
    const source = SOURCES[kind];

    await tx(async (client) => {
      if (change.action === 'claim') {
        // 和出貨、重送使用同一筆來源列鎖，避免從過期清單開出已恢復的案件。
        const { rows: [target] } = await client.query<{ status: string; last_error: string | null }>(
          `SELECT status, last_error FROM ${source.table} WHERE id = $1 FOR UPDATE`,
          [id],
        );
        if (!target) throw notFound('exception');
        if (target.status !== source.status) throw conflict('此異常已離開待處理狀態');
        await client.query(
          `INSERT INTO exception_cases (${source.column}, initial_error) VALUES ($1, $2)
           ON CONFLICT (${source.column}) DO NOTHING`,
          [id, target.last_error],
        );
      }

      const { rows: [entry] } = await client.query<{ id: string; owner_sub: string | null }>(
        `SELECT id, owner_sub FROM exception_cases WHERE ${source.column} = $1 FOR UPDATE`,
        [id],
      );
      if (!entry) throw notFound('exception case');

      if (change.action === 'claim') {
        if (entry.owner_sub === admin.sub) return;
        if (entry.owner_sub !== null) throw conflict('此案件已由其他操作人員認領');
        await client.query('UPDATE exception_cases SET owner_sub = $2, owner_name = $3 WHERE id = $1', [entry.id, admin.sub, actorName]);
      } else if (change.action === 'release') {
        if (entry.owner_sub !== admin.sub) throw conflict('只有認領人可以釋出案件');
        await client.query('UPDATE exception_cases SET owner_sub = NULL, owner_name = NULL WHERE id = $1', [entry.id]);
      }
      await client.query(
        'INSERT INTO exception_case_activity (case_id, action, actor_name, note) VALUES ($1, $2, $3, $4)',
        [entry.id, change.action, actorName, change.action === 'note' ? change.note : null],
      );
    });
    return { ok: true };
  });
}
