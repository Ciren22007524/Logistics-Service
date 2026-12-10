import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, qs } from '../api';
import { Badge, ErrorBox, Loading, Time, useAction, useAsync } from '../components/ui';

const ITEMS = {
  shipment: { title: '建單失敗', action: '重新建單', endpoint: (id: string) => `/shipments/${id}/retry` },
  webhook: { title: 'Webhook 重試用盡', action: '重送 Webhook', endpoint: (id: string) => `/outbox/${id}/redeliver?only_dead=true` },
  label: { title: '標籤取得失敗', action: '重新取標籤', endpoint: (id: string) => `/shipments/${id}/refetch-label` },
  callback: { title: '物流商回調異常', action: '重新處理回調', endpoint: (id: string) => `/callbacks/${id}/retry` },
};
type Kind = keyof typeof ITEMS;

interface ExceptionItem {
  kind: Kind;
  id: string;
  tenant_name: string | null;
  shipment_id: string | null;
  external_ref: string | null;
  description: string;
  attempt_count: number | null;
  can_retry: boolean;
  last_error: string | null;
  last_attempt_at: string | null;
  created_at: string;
}

const PAGE_SIZE = 30;

export function ExceptionsPage() {
  const [kind, setKind] = useState<Kind | ''>('');
  const [page, setPage] = useState(0);
  const { data, error, loading, reload } = useAsync(
    () => api<{ data: ExceptionItem[]; has_more: boolean }>(
      `/admin/api/exceptions${qs({ kind, offset: String(page * PAGE_SIZE), limit: String(PAGE_SIZE) })}`,
    ),
    [kind, page],
  );
  const action = useAction();

  const retry = async (item: ExceptionItem) => {
    const { action: label, endpoint } = ITEMS[item.kind];
    const ok = await action.run(
      () => api(`/admin/api${endpoint(item.id)}`, { method: 'POST', json: {} }),
      `已排程${label}`,
    );
    if (!ok) return;
    if (page === 0) reload();
    else setPage(0);
  };

  return (
    <div className="stack">
      <div className="page-head">
        <h1>物流異常</h1>
        <div className="row">
          <select
            aria-label="異常類型"
            value={kind}
            disabled={loading || action.busy}
            onChange={(event) => {
              setKind(event.target.value as Kind | '');
              setPage(0);
              action.setMessage(null);
            }}
          >
            <option value="">全部異常</option>
            {Object.entries(ITEMS).map(([key, item]) => <option key={key} value={key}>{item.title}</option>)}
          </select>
          <button disabled={loading || action.busy} onClick={reload}>重新整理</button>
        </div>
      </div>
      <ErrorBox error={error} />
      <div aria-live="polite">{action.view}</div>
      {loading ? <Loading /> : !error && data && (
        <>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>異常</th>
                  <th>租戶／託運單</th>
                  <th>失敗原因</th>
                  <th>最近嘗試</th>
                  <th>處理</th>
                </tr>
              </thead>
              <tbody>
                {data.data.map((item) => (
                  <tr key={`${item.kind}:${item.id}`}>
                    <td>
                      <Badge tone="danger">{ITEMS[item.kind].title}</Badge>
                      <div className="mono">{item.description}</div>
                      {item.kind === 'callback' && <Link to={`/carrier-callbacks?id=${item.id}`}>回調 #{item.id}</Link>}
                      {item.kind === 'webhook' && <div className="muted mono">evt_{item.id}</div>}
                    </td>
                    <td>
                      <div>{item.tenant_name ?? '—'}</div>
                      {item.shipment_id && (
                        <Link to={`/shipments/${item.shipment_id}`}>{item.external_ref ?? item.shipment_id}</Link>
                      )}
                    </td>
                    <td style={{ overflowWrap: 'anywhere' }}>{item.last_error ?? '未記錄'}</td>
                    <td>
                      <Time value={item.last_attempt_at} />
                      {!item.last_attempt_at && <div className="muted">建立於 <Time value={item.created_at} /></div>}
                      {item.attempt_count !== null && <div className="muted">嘗試 {item.attempt_count} 次</div>}
                    </td>
                    <td>
                      {item.can_retry && (
                        <button className="small" disabled={action.busy} onClick={() => void retry(item)}>
                          {ITEMS[item.kind].action}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {data.data.length === 0 && (
                  <tr><td colSpan={5} className="muted">此頁沒有待處理異常</td></tr>
                )}
              </tbody>
            </table>
          </div>
          {(page > 0 || data.has_more) && (
            <div className="row">
              <button disabled={page === 0 || action.busy} onClick={() => setPage(page - 1)}>上一頁</button>
              <span>第 {page + 1} 頁</span>
              <button disabled={!data.has_more || action.busy} onClick={() => setPage(page + 1)}>下一頁</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
