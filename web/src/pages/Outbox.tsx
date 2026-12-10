import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api';
import { Badge, ErrorBox, Json, Loading, Time, useAction, useAsync } from '../components/ui';

interface OutboxEvent {
  id: string;
  tenant_id: string;
  event_type: string;
  status: 'PENDING' | 'SENT' | 'DEAD';
  attempt_count: number;
  last_error: string | null;
  next_retry_at: string;
  sent_at: string | null;
  created_at: string;
  envelope: { data: { shipment_id?: string; external_ref?: string; status?: string } };
}

const TONE = { PENDING: 'info', SENT: 'ok', DEAD: 'danger' } as const;

interface Delivery {
  id: string;
  started_at: string;
  duration_ms: number;
  http_status: number | null;
  outcome: 'sent' | 'failed' | 'dead' | 'skipped';
  error_code: 'http_error' | 'timeout' | 'network_error' | 'no_webhook_url' | null;
}

const OUTCOME = { sent: '成功', failed: '失敗，等待重試', dead: '重試用盡', skipped: '略過' };
const REASON = { http_error: 'HTTP 錯誤', timeout: '連線逾時', network_error: '連線失敗', no_webhook_url: '未設定 Webhook 網址' };

function DeliveryHistory({ eventId }: { eventId: string }) {
  const [before, setBefore] = useState<string[]>([]);
  const cursor = before.at(-1);
  const { data, error, loading, reload } = useAsync(
    () => api<{ data: Delivery[]; next_cursor: string | null }>(
      `/admin/api/outbox/${eventId}/deliveries${qs({ before: cursor })}`,
    ),
    [eventId, cursor],
  );
  return (
    <div className="stack">
      <h2>投遞履歷</h2>
      <ErrorBox error={error} />
      {loading ? <Loading /> : !error && data && (
        <>
          {data.data.length === 0 && <div className="muted">目前沒有投遞紀錄</div>}
          {data.data.map((delivery) => (
            <div key={delivery.id}>
              <Time value={delivery.started_at} /> · {OUTCOME[delivery.outcome]}
              {delivery.http_status !== null && ` · HTTP ${delivery.http_status}`}
              {delivery.error_code && ` · ${REASON[delivery.error_code]}`}
              {delivery.outcome !== 'skipped' && ` · ${delivery.duration_ms} ms`}
            </div>
          ))}
          <div className="row">
            {before.length > 0 && <button onClick={() => setBefore(before.slice(0, -1))}>較新紀錄</button>}
            {data.next_cursor && <button onClick={() => setBefore([...before, data.next_cursor!])}>較早紀錄</button>}
            <button onClick={reload}>重新整理履歷</button>
          </div>
        </>
      )}
    </div>
  );
}

export function OutboxPage() {
  const [params, setParams] = useSearchParams();
  const status = params.get('status') ?? '';
  const { data, error, loading, reload } = useAsync(() => api<{ data: OutboxEvent[] }>(`/admin/api/outbox${qs({ status })}`), [status]);
  const action = useAction();
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>Webhook 事件（Outbox）</h1>
          <div className="sub">重試間隔 1m → 5m → 30m → 2h → 6h → 24h，用盡標記 DEAD</div>
        </div>
        <div className="chips">
          {['', 'PENDING', 'DEAD', 'SENT'].map((s) => (
            <span key={s} className={`chip ${status === s ? 'on' : ''}`} onClick={() => setParams(s ? { status: s } : {})}>
              {s || '全部'}
            </span>
          ))}
        </div>
      </div>
      <ErrorBox error={error} />
      {action.view}
      {loading && !data ? (
        <Loading />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>事件</th>
                <th>託運單</th>
                <th>狀態</th>
                <th>錯誤</th>
                <th>時間</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data?.data.map((o) => (
                <tr key={o.id}>
                  <td>
                    <div className="mono">{o.event_type}</div>
                    <div className="muted mono">evt_{o.id}</div>
                    {open === o.id && <Json value={o.envelope} />}
                    {historyId === o.id && <DeliveryHistory key={o.id} eventId={o.id} />}
                  </td>
                  <td>
                    {o.envelope.data.shipment_id ? (
                      <Link to={`/shipments/${o.envelope.data.shipment_id}`}>{o.envelope.data.external_ref}</Link>
                    ) : (
                      '—'
                    )}
                    <div className="muted">{o.envelope.data.status}</div>
                  </td>
                  <td>
                    <Badge tone={TONE[o.status]}>{o.status}</Badge>
                    <div className="muted">嘗試 {o.attempt_count}</div>
                  </td>
                  <td className="mono muted">{o.last_error}</td>
                  <td>
                    <Time value={o.created_at} />
                    {o.status === 'PENDING' && (
                      <div className="muted">
                        下次 <Time value={o.next_retry_at} />
                      </div>
                    )}
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <button className="small" onClick={() => setOpen(open === o.id ? null : o.id)}>
                      內容
                    </button>{' '}
                    <button className="small" aria-expanded={historyId === o.id} onClick={() => setHistoryId(historyId === o.id ? null : o.id)}>
                      投遞履歷
                    </button>{' '}
                    <button
                      className="small"
                      disabled={action.busy}
                      onClick={() => action.run(() => api(`/admin/api/outbox/${o.id}/redeliver`, { method: 'POST', json: {} }), `已排程重送 evt_${o.id}`).then(reload)}
                    >
                      重送
                    </button>
                  </td>
                </tr>
              ))}
              {data?.data.length === 0 && (
                <tr>
                  <td colSpan={6} className="muted" style={{ textAlign: 'center', padding: 24 }}>
                    沒有事件
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
