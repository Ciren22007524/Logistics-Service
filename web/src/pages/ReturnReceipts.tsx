import { useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api';
import { Badge, ErrorBox, Loading, StatusBadge, Time, useAction, useAsync } from '../components/ui';

interface ReturnItem {
  id: string;
  external_ref: string;
  tracking_number: string | null;
  tenant_name: string;
  carrier_code: string;
  carrier_status: 'RETURNING' | 'RETURNED';
  carrier_updated_at: string;
  received_at: string | null;
  received_by: string | null;
  note: string | null;
}

const PAGE_SIZE = 30;

export function ReturnReceiptsPage() {
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const state = params.get('state') ?? '';
  const tenantId = params.get('tenant_id') ?? '';
  const [page, setPage] = useState(0);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const action = useAction();
  const tenants = useAsync(() => api<{ data: { id: string; name: string }[] }>('/admin/api/tenants'), []);
  const { data, error, loading, reload } = useAsync(
    () => api<{ data: ReturnItem[]; has_more: boolean }>(
      `/admin/api/returns${qs({ state, tenant_id: tenantId, q, offset: String(page * PAGE_SIZE) })}`,
    ),
    [state, tenantId, q, page],
  );

  const closeConfirmation = () => {
    setConfirming(null);
    setNote('');
  };

  const filter = (field: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(field, value);
    else next.delete(field);
    closeConfirmation();
    setPage(0);
    setParams(next);
  };

  const confirm = async (event: FormEvent<HTMLFormElement>, id: string) => {
    event.preventDefault();
    const ok = await action.run(async () => {
      const result = await api<{ replayed: boolean }>(`/admin/api/returns/${id}/receive`, {
        method: 'POST',
        json: { note },
      });
      action.setMessage({ tone: 'ok', text: result.replayed ? '這筆退件已有收回紀錄' : '已記錄倉庫收回' });
    });
    if (ok) {
      closeConfirmation();
      reload();
    }
  };

  return (
    <div className="stack">
      <div className="page-head">
        <h1>退件收回</h1>
        <button disabled={loading || action.busy} onClick={reload}>重新整理</button>
      </div>
      <div className="card row">
        <label className="field">
          退件篩選
          <select value={state} disabled={loading || action.busy} onChange={(event) => filter('state', event.target.value)}>
            <option value="">全部退件</option>
            <option value="returning">退回途中</option>
            <option value="pending">待倉庫收回</option>
            <option value="received">倉庫已收回</option>
          </select>
        </label>
        <label className="field">
          租戶
          <select value={tenantId} disabled={loading || action.busy || tenants.loading} onChange={(event) => filter('tenant_id', event.target.value)}>
            <option value="">全部租戶</option>
            {tenants.data?.data.map((tenant) => <option key={tenant.id} value={tenant.id}>{tenant.name}</option>)}
          </select>
        </label>
        <form className="row" onSubmit={(event) => {
          event.preventDefault();
          const search = new FormData(event.currentTarget).get('q');
          filter('q', typeof search === 'string' ? search.trim() : '');
        }}>
          <label className="field">
            搜尋託運單
            <input name="q" key={q} defaultValue={q} maxLength={100} placeholder="外部編號或託運單號" />
          </label>
          <button disabled={loading || action.busy}>搜尋</button>
        </form>
      </div>
      <ErrorBox error={error ?? tenants.error} />
      <div aria-live="polite">{action.view}</div>
      {loading ? <Loading /> : !error && data && (
        <>
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>託運單</th><th>物流商狀態</th><th>倉庫收回</th></tr>
              </thead>
              <tbody>
                {data.data.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <Link to={`/shipments/${item.id}`}>{item.external_ref}</Link>
                      {item.tracking_number && <div className="mono">{item.tracking_number}</div>}
                      <div className="muted">{item.tenant_name} · {item.carrier_code}</div>
                    </td>
                    <td>
                      <StatusBadge status={item.carrier_status} />
                      <div className="muted"><Time value={item.carrier_updated_at} /></div>
                    </td>
                    <td>
                      {item.received_at ? (
                        <>
                          <Badge tone="ok">已收回</Badge>
                          <div>{item.received_by} · <Time value={item.received_at} /></div>
                          {item.note && <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{item.note}</div>}
                        </>
                      ) : item.carrier_status === 'RETURNED' ? (
                        <>
                          <Badge tone="warn">待收回</Badge>
                          {confirming === item.id ? (
                            <form className="stack" onSubmit={(event) => void confirm(event, item.id)}>
                              <label className="field">
                                收回備註（選填）
                                <textarea rows={2} value={note} maxLength={1000} disabled={action.busy}
                                  onChange={(event) => setNote(event.target.value)} />
                              </label>
                              <div className="row">
                                <button className="primary small" disabled={action.busy}>確認已收回</button>
                                <button className="small" type="button" disabled={action.busy} onClick={closeConfirmation}>取消</button>
                              </div>
                            </form>
                          ) : (
                            <div>
                              <button className="small" disabled={action.busy} onClick={() => { setNote(''); setConfirming(item.id); }}>登記收回</button>
                            </div>
                          )}
                        </>
                      ) : (
                        <span className="muted">退回途中</span>
                      )}
                    </td>
                  </tr>
                ))}
                {data.data.length === 0 && <tr><td colSpan={3}>沒有符合條件的退件</td></tr>}
              </tbody>
            </table>
          </div>
          {(page > 0 || data.has_more) && (
            <div className="row">
              <button disabled={page === 0 || action.busy} onClick={() => { closeConfirmation(); setPage(page - 1); }}>上一頁</button>
              <span>第 {page + 1} 頁</span>
              <button disabled={!data.has_more || action.busy} onClick={() => { closeConfirmation(); setPage(page + 1); }}>下一頁</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
