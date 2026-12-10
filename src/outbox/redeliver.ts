import { tx } from '../infra/db/pool.js';
import { audit } from '../infra/db/repositories.js';
import { HttpError, notFound } from '../lib/errors.js';

export async function redeliverWebhook(id: string, actor: string, onlyDead: boolean): Promise<void> {
  await tx(async (client) => {
    const { rows: [event] } = await client.query<{ tenant_id: string }>(
      `UPDATE outbox_events SET status = 'PENDING', attempt_count = 0, next_retry_at = now(),
         last_error = NULL, last_attempt_at = NULL
       WHERE id = $1 AND (NOT $2::boolean OR status = 'DEAD') RETURNING tenant_id`,
      [id, onlyDead],
    );
    if (!event) {
      if (onlyDead && (await client.query('SELECT 1 FROM outbox_events WHERE id = $1', [id])).rowCount) {
        throw new HttpError(409, 'event_not_dead', '此事件已離開重試用盡狀態，請重新整理');
      }
      throw notFound('event');
    }
    await audit(client, { tenant_id: event.tenant_id, actor, action: 'outbox.redeliver', detail: { event_id: id } });
  });
}
